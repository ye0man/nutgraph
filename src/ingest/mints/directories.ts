import type { DataQualityLog } from "../../data-quality.js";
import { fetchJson, fetchText } from "../../util.js";

export interface DirectorySource {
  id: string;
  name?: string;
  url: string;
  /** a JSON list of the directory's mints; when set, the HTML page is not scraped */
  json_url?: string;
  enabled?: boolean;
}

/** A mint as a directory's JSON lists it. Only `url` is required. */
export interface DirectoryMint {
  url: string;
  name?: string;
  pubkey?: string;
  /** NUT-06 version string, "Nutshell/0.21.0" */
  implementation?: string;
  version?: string;
  /** share of the last 30 days the directory found it online, 0..1 */
  uptime?: number;
  units?: string[];
  source: { id: string; url: string };
}

/**
 * Read the mints a directory publishes as JSON: an array of records, or an
 * object holding one. Records the directory has archived are left out; offline
 * ones are kept, since the /v1/info probe decides what is live, not the list.
 */
export async function discoverDirectoryJson(
  sources: DirectorySource[],
  dq: DataQualityLog,
  refresh: boolean,
): Promise<DirectoryMint[]> {
  const found: DirectoryMint[] = [];
  for (const src of sources) {
    if (src.enabled === false || !src.json_url) continue;
    const mints = parseDirectoryJson(await fetchJson<unknown>(src.json_url, { refresh, optional: true }), {
      id: src.id,
      url: src.json_url,
    });
    if (!mints) {
      dq.add({
        code: "DIRECTORY_UNREACHABLE",
        severity: "info",
        subject: src.name ?? src.id,
        detail: `Could not read a mint list from ${src.json_url}.`,
      });
      continue;
    }
    found.push(...mints);
    dq.add({
      code: "DIRECTORY_SCANNED",
      severity: "info",
      subject: src.name ?? src.id,
      detail: `${mints.length} mint(s) listed in its JSON.`,
    });
  }
  return found;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

export function directoryUnits(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const units = new Set<string>();
  for (const raw of value) {
    const unit = str(raw)?.toLowerCase();
    if (unit) units.add(unit);
  }
  return units.size ? [...units].sort() : undefined;
}

/** A directory's 30-day uptime, given as a fraction (`uptime`) or a percentage (`uptimePct30d`). */
function uptimeOf(rec: Record<string, unknown>): { uptime?: number } {
  const pct = rec.uptimePct30dExact ?? rec.uptimePct30d;
  const value = typeof rec.uptime === "number" ? rec.uptime : typeof pct === "number" ? pct / 100 : undefined;
  return value !== undefined && value >= 0 && value <= 1 ? { uptime: Math.round(value * 10000) / 10000 } : {};
}

/** Returns undefined when the payload holds no list of mints at all. */
export function parseDirectoryJson(json: unknown, source: DirectoryMint["source"]): DirectoryMint[] | undefined {
  const list = Array.isArray(json)
    ? json
    : json && typeof json === "object"
      ? Object.values(json).find(Array.isArray)
      : undefined;
  if (!list) return undefined;
  const out: DirectoryMint[] = [];
  for (const r of list as unknown[]) {
    if (!r || typeof r !== "object") continue;
    const rec = r as Record<string, unknown>;
    const url = str(rec.url);
    if (!url || !/^https?:\/\//i.test(url) || rec.archived === true) continue;
    // NUT-06 reports "Implementation/1.2.3" in one field.
    const [implementation, version] = (str(rec.version) ?? "").split("/");
    const units = directoryUnits(rec.units);
    out.push({
      url,
      name: str(rec.name),
      pubkey: str(rec.pubkey)?.toLowerCase(),
      implementation: str(rec.implementation) ?? (version ? str(implementation) : undefined),
      version: version ? str(version) : str(rec.version),
      ...uptimeOf(rec),
      ...(units ? { units } : {}),
      source,
    });
  }
  return out;
}

/** Hosts that show up on directory pages but are never mint endpoints. */
const EXCLUDE_HOSTS = [
  "github.com",
  "gitlab.com",
  "git.cashu.dev",
  "x.com",
  "twitter.com",
  "nostr",
  "primal.net",
  "t.me",
  "discord",
  "youtube.com",
  "docs.google.com",
  "cashu.space",
  "bitcoinmints.com",
  "cashumints.space",
  "cashu.live",
  "mintradar.org",
  "wikipedia.org",
];

/**
 * Best-effort candidate extraction from directory pages: pull every host that
 * appears and let the /v1/info probe decide what is actually a mint. This is
 * deliberately permissive -- a candidate only needs ONE source to be tested,
 * and the probe is the gate.
 */
export async function discoverDirectories(
  sources: DirectorySource[],
  dq: DataQualityLog,
  refresh: boolean,
): Promise<string[]> {
  const found = new Set<string>();
  for (const src of sources) {
    if (src.enabled === false || src.json_url) continue;
    const text = await fetchText(src.url, { refresh, optional: true });
    if (!text) {
      dq.add({
        code: "DIRECTORY_UNREACHABLE",
        severity: "info",
        subject: src.name ?? src.id,
        detail: `Could not fetch directory ${src.url}.`,
      });
      continue;
    }
    const before = found.size;
    for (const m of text.matchAll(/https?:\/\/[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?/gi)) {
      try {
        const u = new URL(m[0]);
        const host = u.host.toLowerCase();
        if (EXCLUDE_HOSTS.some((x) => host === x || host.endsWith("." + x))) continue;
        found.add(`${u.protocol}//${u.host}`);
      } catch {
        /* ignore */
      }
    }
    dq.add({
      code: "DIRECTORY_SCANNED",
      severity: "info",
      subject: src.name ?? src.id,
      detail: `+${found.size - before} candidate host(s).`,
    });
  }
  return [...found];
}
