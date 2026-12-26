import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { CodeHost, HostRead, RepoContents, RepoMeta } from "./types.js";
import type { DataQualityLog } from "../data-quality.js";
import {
  compareManifestPaths,
  isManifestPath,
  parseRepoManifests,
  type ManifestText,
} from "../ingest/manifests.js";
import {
  CACHE_DIR,
  cacheAgeMs,
  fetchJson,
  fetchJsonPost,
  fetchResult,
  githubToken,
  pMap,
  sleep,
} from "../util.js";
import { compareVersions, parseVersion } from "../../site/range.js";

const GRAPHQL = "https://api.github.com/graphql";

interface GraphqlRepo {
  nameWithOwner: string;
  stargazerCount: number;
  forkCount: number;
  isArchived: boolean;
  createdAt: string;
  pushedAt: string;
  homepageUrl: string | null;
  repositoryTopics: { nodes: Array<{ topic: { name: string } }> } | null;
  parent: { nameWithOwner: string } | null;
  primaryLanguage: { name: string } | null;
  issues: { totalCount: number };
  releases: { totalCount: number; nodes: Array<{ publishedAt: string }> };
  refs: { nodes: Array<{ name: string }> } | null;
  defaultBranchRef: { target: { committedDate?: string } } | null;
}

const REPO_QUERY = `
query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    stargazerCount
    forkCount
    isArchived
    createdAt
    pushedAt
    homepageUrl
    repositoryTopics(first: 20) { nodes { topic { name } } }
    parent { nameWithOwner }
    primaryLanguage { name }
    issues(states: OPEN) { totalCount }
    releases(first: 1, orderBy: { field: CREATED_AT, direction: DESC }) {
      totalCount
      nodes { publishedAt }
    }
    refs(refPrefix: "refs/tags/", first: 30, orderBy: { field: TAG_COMMIT_DATE, direction: DESC }) {
      nodes { name }
    }
    defaultBranchRef { target { ... on Commit { committedDate } } }
  }
}`;

/** Large monorepos (cdk) have ~50 manifests; beyond this we are reading noise. */
export const MAX_MANIFESTS = 60;
export const MAX_SOURCE_FILES = 40;
/** Contributor counts move slowly and cost one REST call each. */
const CONTRIBUTORS_MAX_AGE_MS = 7 * 24 * 3_600_000;

interface Blob {
  path: string;
  type: string;
  sha: string;
  size?: number;
}

export class GitHubHost implements CodeHost {
  id = "github";
  private token?: string;
  private refresh: boolean;
  /** Per-run budget for anonymous API calls (GitHub allows ~60/hour/IP). */
  private unauthBudget = 45;
  private blobs = new Map<string, Blob[]>();

  constructor(opts: { token?: string; refresh?: boolean } = {}) {
    this.token = opts.token ?? githubToken() ?? ghToken();
    this.refresh = opts.refresh ?? false;
  }

  private takeUnauth(): boolean {
    if (this.unauthBudget <= 0) return false;
    this.unauthBudget--;
    return true;
  }

  private headers(): Record<string, string> {
    return this.token ? { authorization: `Bearer ${this.token}` } : {};
  }

  async fetchRepoMeta(repo: string): Promise<HostRead<RepoMeta>> {
    const [owner, name] = repo.split("/");
    if (!owner || !name) return { status: "missing" };
    type Response = {
      data?: { repository: GraphqlRepo | null };
      errors?: Array<{ type?: string }>;
    };
    const notFound = (j: Response | undefined): boolean =>
      Boolean(j?.errors?.some((e) => e.type === "NOT_FOUND"));
    for (let attempt = 1; attempt <= 4; attempt++) {
      const res = await fetchJsonPost<Response>(
        GRAPHQL,
        { query: REPO_QUERY, variables: { owner, name } },
        {
          refresh: this.refresh,
          headers: this.headers(),
          // GitHub answers HTTP 200 with an `errors` body when it is rate
          // limiting. That is retryable and must never be cached.
          shouldCache: (j) => Boolean((j as Response)?.data?.repository),
        },
      );
      const r = res?.data?.repository;
      if (r) return { status: "ok", value: toMeta(repo, r) };
      // A fine-grained token cannot see repos it was not granted, so only an
      // anonymous read settles whether the repo is really gone.
      if (notFound(res)) return this.restRepoMeta(repo);
      await sleep(500 * attempt * attempt);
    }
    return this.restRepoMeta(repo);
  }

  private async restRepoMeta(repo: string): Promise<HostRead<RepoMeta>> {
    if (!this.takeUnauth()) return { status: "failed" };
    const res = await fetchResult(`https://api.github.com/repos/${repo}`, {
      refresh: this.refresh,
      silent: true,
    });
    if (res.status !== "ok") return { status: res.status };
    const j = JSON.parse(res.text ?? "{}") as {
      stargazers_count?: number;
      forks_count?: number;
      open_issues_count?: number;
      created_at?: string;
      pushed_at?: string;
      archived?: boolean;
      homepage?: string | null;
      topics?: string[];
    };
    if (j.stargazers_count === undefined) return { status: "failed" };
    return {
      status: "ok",
      value: {
        stars: j.stargazers_count,
        forks: j.forks_count,
        openIssues: j.open_issues_count,
        createdAt: j.created_at,
        pushedAt: j.pushed_at,
        lastCommit: j.pushed_at,
        archived: j.archived,
        homepage: j.homepage?.trim() || undefined,
        topics: (j.topics ?? []).map((topic) => topic.toLowerCase()),
      },
    };
  }

  platformHints(repo: string): string[] {
    return platformsFromPaths((this.blobs.get(repo) ?? []).map((b) => b.path));
  }

  listFiles(repo: string): string[] {
    return (this.blobs.get(repo) ?? []).map((b) => b.path);
  }

  /** Lockfiles run to megabytes; anything larger than this is not worth a nightly download. */
  async readFile(repo: string, path: string): Promise<string | undefined> {
    const blob = this.blobs.get(repo)?.find((b) => b.path === path);
    if (!blob || (blob.size ?? 0) > 12_000_000) return undefined;
    return (await this.readBlob(repo, blob)) || undefined;
  }

  hasFile(repo: string, path: string): boolean | undefined {
    return this.blobs.get(repo)?.some((b) => b.path === path);
  }

  /** Walk the repo tree and parse every manifest, nested ones included. */
  async fetchContents(repo: string): Promise<HostRead<RepoContents>> {
    const url = `https://api.github.com/repos/${repo}/git/trees/HEAD?recursive=1`;
    const opts = { refresh: this.refresh, silent: true };
    let res = await fetchResult(url, { ...opts, headers: this.headers() });
    if (res.status !== "ok" && this.takeUnauth()) {
      // `#anon` changes our cache key without affecting the request.
      res = await fetchResult(`${url}#anon`, opts);
    }
    if (res.status !== "ok") return { status: res.status };

    const tree = (JSON.parse(res.text ?? "{}") as { tree?: Blob[] }).tree ?? [];
    this.blobs.set(repo, tree.filter((t) => t.type === "blob"));
    const manifests = this.blobs
      .get(repo)!
      .filter((t) => isManifestPath(t.path))
      .sort((a, b) => compareManifestPaths(a.path, b.path))
      .slice(0, MAX_MANIFESTS);

    const files: ManifestText[] = [];
    const unread: string[] = [];
    await pMap(manifests, 8, async (blob) => {
      const text = await this.readBlob(repo, blob);
      if (text === undefined) unread.push(blob.path);
      else files.push({ path: blob.path, text });
    });
    files.sort((a, b) => compareManifestPaths(a.path, b.path));
    const parsed = parseRepoManifests(files);
    return {
      status: "ok",
      value: {
        dependencies: parsed.dependencies,
        publishes: parsed.publishes,
        manifests: files.length,
        failed: [...parsed.failed, ...unread],
      },
    };
  }

  /**
   * Read one file. Cached by blob sha, so the content can never go stale and a
   * nightly run only downloads files that actually changed.
   */
  private async readBlob(repo: string, { path, sha }: Blob): Promise<string | undefined> {
    const url = `https://raw.githubusercontent.com/${repo}/HEAD/${path.split("/").map(encodeURIComponent).join("/")}`;
    const res = await fetchResult(url, { cacheKey: `blob:${sha}:${path}`, maxAgeMs: Infinity, silent: true });
    if (res.status === "ok") return res.text ?? "";
    return res.status === "missing" ? "" : undefined;
  }

  async findSource(repo: string, path: RegExp, text: RegExp): Promise<string | undefined> {
    const candidates = (this.blobs.get(repo) ?? [])
      .filter((b) => isFirstPartySource(b.path) && path.test(b.path) && (b.size ?? 0) < 500_000)
      .sort((a, b) => a.path.length - b.path.length)
      .slice(0, MAX_SOURCE_FILES);
    const hits: string[] = [];
    await pMap(candidates, 8, async (blob) => {
      if (!hits.length && text.test((await this.readBlob(repo, blob)) ?? "")) hits.push(blob.path);
    });
    return hits[0];
  }

  /** Distinct-contributor count via REST (GraphQL has no count field). */
  async fetchContributors(repo: string): Promise<number | undefined> {
    const cacheFile = join(CACHE_DIR, `contrib-${hash(repo)}.json`);
    const age = await cacheAgeMs(cacheFile);
    const cached = async (): Promise<number | undefined> =>
      age === undefined ? undefined : (JSON.parse(await readFile(cacheFile, "utf8")) as number);
    if (!this.refresh && age !== undefined && age <= CONTRIBUTORS_MAX_AGE_MS) return cached();
    try {
      const res = await fetch(
        `https://api.github.com/repos/${repo}/contributors?per_page=1&anon=1`,
        { headers: this.headers() },
      );
      if (!res.ok) return cached();
      const link = res.headers.get("link") ?? "";
      const m = link.match(/[?&]page=(\d+)>;\s*rel="last"/);
      const count = m ? Number(m[1]) : ((await res.json()) as unknown[]).length;
      await mkdir(CACHE_DIR, { recursive: true });
      await writeFile(cacheFile, JSON.stringify(count), "utf8");
      return count;
    } catch {
      return cached();
    }
  }
}

/** Build files that only exist when a project targets that platform. Examples and vendored trees do not count. */
const PLATFORM_FILES: Array<[string, RegExp]> = [
  ["ios", /(^|\/)(ios\/[^/]+\.xcodeproj\/|[^/]+\.xcodeproj\/project\.pbxproj$|ios\/Podfile$)/i],
  ["android", /(^|\/)(android\/app\/|app\/src\/main\/AndroidManifest\.xml$)/i],
  ["desktop", /(^|\/)(src-tauri\/tauri\.conf\.json|electron-builder\.(json|ya?ml|js)|forge\.config\.[cm]?[jt]s)$/i],
  ["extension", /(^|\/)(manifest\.v[23]\.json|wxt\.config\.[jt]s|plasmo\.config\.[jt]s)$/i],
  ["web", /^(index\.html|public\/index\.html|(vite|next|nuxt|quasar|svelte|astro)\.config\.[cm]?[jt]s)$/i],
];

export function platformsFromPaths(paths: string[]): string[] {
  const own = paths.filter((p) => !/(^|\/)(node_modules|vendor|third_party|examples?|samples?|demo|docs?|tests?)\//i.test(p));
  const platforms = PLATFORM_FILES.filter(([, re]) => own.some((p) => re.test(p))).map(([name]) => name);
  if (!platforms.length && own.includes("Cargo.toml") && own.some((p) => /^src\/(main|bin\/[^/]+)\.rs$/.test(p))) {
    platforms.push("cli");
  }
  return platforms;
}

/** Source the project wrote, as opposed to docs, bundles and vendored copies. */
export function isFirstPartySource(path: string): boolean {
  return (
    /\.(ts|tsx|js|jsx|mjs|py|rs|go|java|kt|kts|swift|dart|cs|c|cc|cpp|h|hpp|ex|exs|zig|php|rb)$/i.test(path) &&
    !/(^|\/)(node_modules|dist|build|vendor|third_party|bundles?|tests?|examples?)\/|\.min\.|[._-]bundle\./i.test(path)
  );
}

function toMeta(repo: string, r: GraphqlRepo): RepoMeta {
  return {
    stars: r.stargazerCount,
    forks: r.forkCount,
    openIssues: r.issues.totalCount,
    releases: r.releases.totalCount,
    createdAt: r.createdAt,
    pushedAt: r.pushedAt,
    lastCommit: r.defaultBranchRef?.target?.committedDate,
    lastRelease: r.releases.nodes[0]?.publishedAt,
    archived: r.isArchived,
    language: r.primaryLanguage?.name.toLowerCase(),
    forkOf: r.parent?.nameWithOwner.toLowerCase(),
    homepage: r.homepageUrl?.trim() || undefined,
    topics: (r.repositoryTopics?.nodes ?? []).map((n) => n.topic.name.toLowerCase()),
    latestVersion: newestStable((r.refs?.nodes ?? []).map((t) => t.name)),
    movedTo:
      r.nameWithOwner.toLowerCase() === repo.toLowerCase() ? undefined : r.nameWithOwner.toLowerCase(),
  };
}

export function newestStable(tags: string[]): string | undefined {
  const stable = tags
    .map((tag) => ({ tag, v: parseVersion(tag) }))
    .filter((t) => t.v && t.v.parts === 3 && !t.v.pre.length);
  stable.sort((a, b) => compareVersions(b.v!, a.v!));
  return stable[0]?.tag.replace(/^v/, "");
}

function hash(s: string): string {
  return createHash("sha1").update(s).digest("hex");
}

/**
 * Report whether we have a working token and how much API budget remains.
 * This is the first thing to look at when a CI run has many METADATA_MISSING
 * issues, so it is always read live.
 */
export async function logAuthStatus(dq: DataQualityLog): Promise<void> {
  const token = githubToken() ?? ghToken();
  if (!token) {
    dq.add({
      code: "UNAUTHENTICATED",
      severity: "warn",
      subject: "github",
      detail: "No token available; API calls are unauthenticated and rate-limited to 60/hour.",
      suggestion: "Set the GITHUB_TOKEN or GH_TOKEN environment variable.",
    });
    return;
  }
  const live = {
    headers: { authorization: `Bearer ${token}` },
    refresh: true,
    offlineFallback: false,
  };
  const user = await fetchJson<{ login?: string }>("https://api.github.com/user", live);
  if (!user?.login) {
    dq.add({
      code: "AUTH_REJECTED",
      severity: "warn",
      subject: "github token",
      detail: "A token is set but GitHub rejected it for /user (403/401).",
      suggestion:
        "Most likely expired, or a fine-grained PAT that does not include these repos. Use a classic PAT with public_repo, or grant the fine-grained token access to all repositories.",
    });
    return;
  }
  const rl = await fetchJson<{
    resources?: { graphql?: { remaining?: number; limit?: number }; core?: { remaining?: number } };
  }>("https://api.github.com/rate_limit", live);
  dq.add({
    code: "AUTH_STATUS",
    severity: "info",
    subject: user.login,
    detail: `graphql ${rl?.resources?.graphql?.remaining ?? "?"}/${rl?.resources?.graphql?.limit ?? "?"}, core remaining ${rl?.resources?.core?.remaining ?? "?"}.`,
  });
}

function ghToken(): string | undefined {
  try {
    return execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim() || undefined;
  } catch {
    return undefined;
  }
}
