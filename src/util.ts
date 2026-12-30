import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";

export const ROOT = resolve(process.cwd());
export const CACHE_DIR = join(ROOT, "data", "cache");
export const DIST_DIR = join(ROOT, "dist");

export function path(...parts: string[]): string {
  return join(ROOT, ...parts);
}

export async function exists(p: string): Promise<boolean> {
  try {
    await access(p, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function readYaml<T = unknown>(p: string): Promise<T> {
  const raw = await readFile(p, "utf8");
  return parseYaml(raw) as T;
}

export async function readJson<T = unknown>(p: string): Promise<T> {
  return JSON.parse(await readFile(p, "utf8")) as T;
}

export async function writeJson(p: string, data: unknown): Promise<void> {
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, JSON.stringify(data, null, 2) + "\n", "utf8");
}

export async function writeText(p: string, data: string): Promise<void> {
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, data, "utf8");
}

function sha1(s: string): string {
  return createHash("sha1").update(s).digest("hex");
}

export interface FetchOptions {
  /** ignore any cached copy, however recent (a failed fetch may still fall back to it) */
  refresh?: boolean;
  /** how old a cached copy may be before it must be refetched */
  maxAgeMs?: number;
  /** cache identity, when it is something better than the URL (e.g. a git blob sha) */
  cacheKey?: string;
  /** return an expired cached copy if the network fails (default true) */
  offlineFallback?: boolean;
  /**
   * nice to have: an outage is still reported as stale, but does not count
   * against the publish check
   */
  optional?: boolean;
  /** suppress the console warning on failure */
  silent?: boolean;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

/**
 * Cached responses expire. Without this, a cache restored by CI is served
 * forever and the nightly build republishes the same facts with a new date.
 */
export const DEFAULT_MAX_AGE_MS = Number(process.env.NUTGRAPH_MAX_AGE_HOURS ?? "12") * 3_600_000;

export type FetchStatus =
  | "ok"
  /** the server says it does not exist (404, 410, 451) or is empty (409) */
  | "missing"
  /** no usable response and no cached copy */
  | "failed";

export interface FetchResult {
  status: FetchStatus;
  text?: string;
}

/** What the run actually read, so the publish check can judge freshness. */
export const fetchStats = {
  network: 0,
  cached: 0,
  failed: 0,
  /** expired copies served because a refetch failed */
  stale: [] as Array<{ url: string; ageHours: number; optional: boolean; error: string }>,
};

export async function cacheAgeMs(file: string): Promise<number | undefined> {
  try {
    return Date.now() - (await stat(file)).mtimeMs;
  } catch {
    return undefined;
  }
}

interface CachedRequest {
  url: string;
  init?: RequestInit;
  cacheFile: string;
  attempts: number;
  /** decide whether a successful body is worth caching and returning as fresh */
  shouldCache?: (text: string) => boolean;
}

const MISSING = new Set([404, 409, 410, 451]);

/**
 * The one network path. A copy younger than `maxAgeMs` is served from disk;
 * otherwise we refetch, and only fall back to the expired copy if that fails
 * (recorded in `fetchStats.stale`). An empty file is a cached "missing".
 */
async function cachedRequest(req: CachedRequest, opts: FetchOptions): Promise<FetchResult> {
  const {
    refresh = false,
    maxAgeMs = DEFAULT_MAX_AGE_MS,
    offlineFallback = true,
    optional = false,
    silent = false,
    headers = {},
    timeoutMs = 30000,
  } = opts;
  const fromCache = async (): Promise<FetchResult> => {
    const text = await readFile(req.cacheFile, "utf8");
    return text.length ? { status: "ok", text } : { status: "missing" };
  };

  const age = await cacheAgeMs(req.cacheFile);
  if (!refresh && age !== undefined && age <= maxAgeMs) {
    const hit = await fromCache();
    if (hit.status === "missing" || !req.shouldCache || req.shouldCache(hit.text ?? "")) {
      fetchStats.cached++;
      return hit;
    }
  }

  let lastError = "";
  for (let attempt = 1; attempt <= req.attempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(req.url, {
        ...req.init,
        headers: { "user-agent": "nutgraph/0.0.1", ...headers },
        signal: controller.signal,
      });
      if (MISSING.has(res.status)) {
        await mkdir(CACHE_DIR, { recursive: true });
        await writeFile(req.cacheFile, "", "utf8");
        fetchStats.network++;
        return { status: "missing" };
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      fetchStats.network++;
      if (!req.shouldCache || req.shouldCache(text)) {
        await mkdir(CACHE_DIR, { recursive: true });
        await writeFile(req.cacheFile, text, "utf8");
      }
      return { status: "ok", text };
    } catch (err) {
      lastError = (err as Error).message;
      if (attempt < req.attempts) await sleep(500 * attempt * attempt);
    } finally {
      clearTimeout(timer);
    }
  }

  if (offlineFallback && age !== undefined) {
    fetchStats.stale.push({ url: req.url, ageHours: Math.round(age / 3_600_000), optional, error: lastError });
    return fromCache();
  }
  fetchStats.failed++;
  if (!silent) console.warn(`[fetch] failed: ${req.url} -- ${lastError}`);
  return { status: "failed" };
}

/** Fetch a URL, keeping "does not exist" distinct from "could not be read". */
export async function fetchResult(url: string, opts: FetchOptions = {}): Promise<FetchResult> {
  const cacheFile = join(CACHE_DIR, `${sha1(opts.cacheKey ?? url)}.txt`);
  return cachedRequest({ url, cacheFile, attempts: 3 }, opts);
}

/** Fetch a URL as text, or undefined if it is missing or unreadable. */
export async function fetchText(url: string, opts: FetchOptions = {}): Promise<string | undefined> {
  return (await fetchResult(url, opts)).text;
}

export async function fetchJson<T>(url: string, opts: FetchOptions = {}): Promise<T | undefined> {
  const text = await fetchText(url, opts);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

/**
 * Cached POST returning JSON (used for GraphQL). The cache key includes the
 * request body so different queries don't collide.
 */
export async function fetchJsonPost<T>(
  url: string,
  body: unknown,
  opts: FetchOptions & { shouldCache?: (json: unknown) => boolean } = {},
): Promise<T | undefined> {
  const { shouldCache, headers = {}, ...rest } = opts;
  const payload = JSON.stringify(body);
  const { text } = await cachedRequest(
    {
      url,
      init: { method: "POST", body: payload },
      cacheFile: join(CACHE_DIR, `${sha1(url + "\n" + payload)}.json`),
      attempts: 4,
      shouldCache: shouldCache && ((t) => shouldCache(tryParse(t))),
    },
    { ...rest, headers: { "content-type": "application/json", ...headers } },
  );
  return text === undefined ? undefined : (tryParse(text) as T | undefined);
}

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Minimal p-map with bounded concurrency. */
export async function pMap<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let i = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]!);
  });
  await Promise.all(workers);
}

export function githubToken(): string | undefined {
  return process.env.GITHUB_TOKEN || process.env.GH_TOKEN || process.env.GH_PAT;
}
export function slugify(s: string): string {
  return s
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Canonical node ids for repo-backed nodes are lowercased (GitHub owner/repo is
 * case-insensitive); synthetic ids like "NUT-07" or "spec" are left as-is.
 */
export function normalizeNodeId(id: string): string {
  return id.includes("/") ? id.toLowerCase() : id;
}

/** Extract owner/repo from a github.com URL, or undefined. */
export function githubRepoFromUrl(url: string): string | undefined {
  const m = url.match(/^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/#?]+)/i);
  if (!m) return undefined;
  return `${m[1]}/${m[2]}`.replace(/\.git$/, "");
}

/** Extract a lowercased owner/repo from any git URL form (https, ssh, scp-like, git+). */
export function githubRepoFromGitUrl(url: string): string | undefined {
  const m = url.match(/github\.com[/:]([\w.-]+)\/([\w.-]+)/i);
  return m ? `${m[1]}/${m[2]}`.replace(/\.git$/, "").toLowerCase() : undefined;
}

/** Extract an owner-only github.com URL (e.g. github.com/foo -- an org/user
 * page, not a repo), or undefined. */
export function githubOwnerFromUrl(url: string): string | undefined {
  const m = url.match(/^https?:\/\/(?:www\.)?github\.com\/([^/#?]+)\/?(?:[#?].*)?$/i);
  if (!m) return undefined;
  return m[1];
}

/** Extract owner/repo from a git.cashu.dev (forgejo) URL, or undefined. */
export function forgejoRepoFromUrl(url: string): string | undefined {
  const m = url.match(/^https?:\/\/git\.cashu\.dev\/([^/]+)\/([^/#?]+)/i);
  if (!m) return undefined;
  return `${m[1]}/${m[2]}`.replace(/\.git$/, "");
}

const CODE_HOSTS = new Set(["github.com", "gitlab.com", "codeberg.org", "git.cashu.dev", "bitbucket.org"]);

/** Does this link to code, on any host, including ones we have no adapter for? */
export function isCodeHostUrl(url: string): boolean {
  return URL.canParse(url) && CODE_HOSTS.has(new URL(url).hostname.replace(/^www\./, ""));
}

/** A public project site or store link, excluding repository hosts. */
export function projectHomepage(value?: string): string | undefined {
  const site = value?.trim();
  if (!site || !/^https?:\/\//i.test(site) || !URL.canParse(site)) return undefined;
  return isCodeHostUrl(site) ? undefined : site;
}

export function nowIso(): string {
  return new Date().toISOString();
}
