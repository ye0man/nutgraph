import type { Edge, Node, SourceRef } from "../../schema.js";
import type { DataQualityLog } from "../../data-quality.js";
import { exists, fetchJson, nowIso, path, pMap, readJson, readYaml, writeJson } from "../../util.js";
import { discoverNostr, type MintAnnouncement } from "./nostr.js";
import { directoryUnits, discoverDirectories, discoverDirectoryJson, type DirectorySource } from "./directories.js";
import { normalizeMintUrl, normalizeNetwork, parseMintVersion, probeMint, type MintInfo } from "./probe.js";

interface SourcesFile {
  nostr?: { kinds?: number[]; relays?: string[] };
  mint_directory?: { json_url?: string };
  directories?: DirectorySource[];
  wallet_seeds?: Array<{ id: string; repo: string }>;
}
interface SeedFile {
  mints?: Array<{ url: string; note?: string }>;
}

export interface MintResolution {
  nodes: Node[];
  edges: Edge[];
  candidates: number;
  probed: number;
  live: number;
}

interface Candidate {
  url: string;
  pubkey?: string;
  network?: string;
  name?: string;
  nuts?: number[];
  implementation?: string;
  version?: string;
  softwareSource?: SourceRef;
  uptime?: number;
  units?: string[];
  sources: SourceRef[];
}

/** What a mint node carries beyond its identity. */
interface MintFacts {
  software?: string;
  softwareVersion?: string;
  units?: string[];
  uptime?: number;
}

/** How long a known mint may stay silent before it is no longer probed. */
export const FORGET_AFTER_DAYS = 30;
const TEST_MARKER = /test|regtest|signet|fake/i;
const REAL_UNITS = new Set(["sat", "msat", "usd", "eur", "gbp", "chf", "cad", "jpy", "btc"]);
const PUBKEY = /^0[23][0-9a-f]{64}$/;

/**
 * M3/M2: discover mints from NIP-87 relays, directory pages, and a small seed
 * list; probe each /v1/info (clearnet + optional Tor); canonicalize by NUT-06
 * pubkey; emit mint_instance nodes plus `implements` (NUT support) and `runs`
 * (software) edges.
 */
export async function resolveMints(
  validNutIds: Set<string>,
  dq: DataQualityLog,
  refresh: boolean,
  softwareAliases: Array<{ id: string; aliases: string[] }> = [],
  { persistMints = true } = {},
): Promise<MintResolution> {
  const sourcesFile = await readYaml<SourcesFile>(path("discovery", "sources.yaml"));
  const seedFile = await readYaml<SeedFile>(path("discovery", "mints-seed.yaml"));
  const enabled = (process.env.NUTGRAPH_MINT_SOURCES ?? "seed,directory_json,nostr")
    .split(",")
    .map((s) => s.trim());
  const torSocks = process.env.NUTGRAPH_TOR_SOCKS;
  const limit = Number(process.env.NUTGRAPH_MINT_LIMIT ?? "500");

  const candidates = new Map<string, Candidate>();
  const addCandidate = (c: Candidate): void => {
    const key = normalizeMintUrl(c.url);
    if (!key) return;
    const pubkey = typeof c.pubkey === "string" ? c.pubkey.trim().toLowerCase() : "";
    c.pubkey = PUBKEY.test(pubkey) ? pubkey : undefined;
    const prev = candidates.get(key);
    if (prev) {
      prev.sources.push(...c.sources);
      prev.pubkey ??= c.pubkey;
      prev.network ??= c.network;
      prev.name ??= c.name;
      prev.nuts ??= c.nuts;
      prev.uptime ??= c.uptime;
      prev.units ??= c.units;
      if (!prev.implementation && c.implementation) {
        prev.implementation = c.implementation;
        prev.version = c.version;
        prev.softwareSource = c.softwareSource;
      }
    } else {
      candidates.set(key, { ...c, url: key });
    }
  };

  if (enabled.includes("seed")) {
    for (const m of seedFile.mints ?? []) {
      addCandidate({ url: m.url, sources: [{ kind: "mints-seed", ref: m.note }] });
    }
  }

  // Primary source: the mint directory's structured JSON (already probed every
  // 6h; carries implementation + version so `runs` edges are accurate).
  if (enabled.includes("directory_json")) {
    await loadMintDirectory(sourcesFile, dq, refresh, addCandidate);
    // Other directories that publish their list as JSON. They add candidates and
    // hints; unlike the directory above, a mint they list still has to answer.
    for (const m of await discoverDirectoryJson(sourcesFile.directories ?? [], dq, refresh)) {
      const source: SourceRef = { kind: "directory", ref: m.source.id, url: m.source.url };
      addCandidate({
        url: m.url,
        name: m.name,
        pubkey: m.pubkey,
        implementation: m.implementation,
        version: m.version,
        uptime: m.uptime,
        units: m.units,
        softwareSource: source,
        sources: [source],
      });
    }
  }

  // Remember mints discovered on previous runs. Relay/directory discovery is
  // best-effort (datacenter IPs are often blocked), but once we know a mint's
  // URL we can probe it directly -- so coverage never shrinks on a bad network
  // night. This is the persistence that keeps the nightly build honest.
  const knownPath = path("data", "known-mints.json");
  const knownFile = (await exists(knownPath))
    ? await readJson<{ urls?: string[]; last_answered?: Record<string, string> }>(knownPath)
    : {};
  const known: string[] = knownFile.urls ?? [];
  for (const u of known) addCandidate({ url: u, sources: [{ kind: "known-mints" }] });

  if (enabled.includes("directories")) {
    const urls = await discoverDirectories(sourcesFile.directories ?? [], dq, refresh);
    for (const u of urls) addCandidate({ url: u, sources: [{ kind: "directory", ref: u }] });
  }

  const recommenderCounts = new Map<string, number>();
  if (enabled.includes("nostr")) {
    const { announcements, recommenderCounts: rc, walletMints } = await discoverNostr(
      sourcesFile.nostr?.relays ?? [],
      sourcesFile.nostr?.kinds ?? [38172, 38000],
      dq,
    );
    for (const [k, v] of rc) recommenderCounts.set(k, v);
    for (const a of announcements) addCandidate(announcementToCandidate(a));
    // NIP-60 mints in active use: URLs only, no user linkage.
    for (const u of walletMints) addCandidate({ url: u, sources: [{ kind: "nostr", ref: "kind:17375" }] });
  }

  const list = [...candidates.values()].slice(0, limit);
  const byPubkey = new Map<string, { info: MintInfo; candidate: Candidate }>();
  // Every URL that answered, including alternates of a mint we keep under another
  // URL, so the directory fallback below cannot add it a second time.
  const probedUrls = new Set<string>();
  const attempted = new Set<string>();

  await pMap(list, 8, async (c) => {
    if (!torSocks && new URL(c.url).hostname.endsWith(".onion")) return;
    attempted.add(c.url);
    const info = await probeMint(c.url, {
      socksProxy: torSocks,
      networkHint: c.network,
    });
    if (!info) return;
    probedUrls.add(c.url);
    const existing = byPubkey.get(info.pubkey);
    if (!existing) {
      byPubkey.set(info.pubkey, { info, candidate: c });
    } else if (!existing.info.nuts.length && info.nuts.length) {
      byPubkey.set(info.pubkey, { info, candidate: c });
    }
  });

  const nodes: Node[] = [];
  const edges: Edge[] = [];

  const addMint = (
    id: string,
    name: string,
    url: string,
    network: string | undefined,
    software: string | undefined,
    version: string | undefined,
    nuts: number[],
    sources: SourceRef[],
    metrics: Node["metrics"],
    evidence: SourceRef,
    softwareSource: SourceRef = evidence,
    facts: MintFacts = {},
  ): void => {
    // A mint rarely says which network it is on. One that answers, deals in a
    // real unit and carries no test marker is on mainnet; say that it is a guess.
    const stated = normalizeNetwork(network);
    const guessMainnet =
      !stated &&
      evidence.kind === "mint-probe" &&
      (facts.units ?? []).some((u) => REAL_UNITS.has(u)) &&
      !TEST_MARKER.test(`${url} ${name}`);
    if (guessMainnet) {
      sources = [...sources, { kind: "inferred", note: "network: mainnet (answers, real unit, no test marker)" }];
    }
    nodes.push({
      id,
      type: "mint_instance",
      name,
      host: "none",
      repos: [],
      url,
      status: "active",
      aliases: [id.replace(/^mint:/, "")],
      tags: [],
      nuts: [],
      network: stated ?? (guessMainnet ? "mainnet" : undefined),
      ...(facts.software ? { software: facts.software } : {}),
      ...(facts.softwareVersion ? { software_version: facts.softwareVersion } : {}),
      ...(facts.units?.length ? { units: facts.units } : {}),
      primary_parent: software ?? "spec",
      sources,
      metrics: { ...metrics, ...(facts.uptime !== undefined ? { uptime: facts.uptime } : {}) },
      scores: {},
    });
    if (software) {
      edges.push({
        from: id,
        to: software,
        type: "runs",
        sources: [version ? { ...softwareSource, ref: `version ${version}` } : softwareSource],
        confidence: softwareSource.kind === "mint-probe" ? 0.6 : 0.5,
        scope: [],
      });
    }
    for (const n of nuts) {
      const nutId = `NUT-${String(n).padStart(2, "0")}`;
      if (!validNutIds.has(nutId)) continue;
      edges.push({
        from: id,
        to: nutId,
        type: "implements",
        sources: [evidence],
        confidence: evidence.kind === "mint-probe" ? 0.95 : 0.8,
        scope: ["mint"],
      });
    }
  };

  for (const { info, candidate } of byPubkey.values()) {
    // An explicit NUT-06 implementation wins even when a directory still lists
    // the previous software. Don't pair an unknown implementation with a stale one.
    const version = typeof info.version === "string" ? info.version.trim() : "";
    const live = detectSoftware(version.split("/")[0], softwareAliases);
    const allowFallback = !live && !version.includes("/");
    const hint = allowFallback ? implementationToNode(candidate.implementation, softwareAliases) : undefined;
    const software = live ?? hint ?? (allowFallback ? detectSoftware(info.name, softwareAliases) : undefined);
    const recommenders = recommenderCounts.get(info.pubkey);
    const endpoint = `${info.url}/v1/info`;
    const evidence: SourceRef = { kind: "mint-probe", ref: endpoint, url: endpoint };
    addMint(
      `mint:${info.pubkey}`,
      info.name ?? candidate.name ?? new URL(info.url).host,
      info.url,
      info.network,
      software,
      version || (hint ? candidate.version : undefined),
      info.nuts,
      dedupeSources([...candidate.sources, evidence]),
      recommenders !== undefined ? { recommenders } : {},
      evidence,
      hint ? candidate.softwareSource : undefined,
      {
        // What the mint says about itself; a directory's word only where it said nothing.
        ...(version
          ? { software: parseMintVersion(version).software, softwareVersion: parseMintVersion(version).version }
          : hint
            ? { software: candidate.implementation, softwareVersion: candidate.version }
            : {}),
        units: info.units.length ? info.units : candidate.units,
        uptime: candidate.uptime,
      },
    );
  }

  // Mints the directory lists as online but this network (e.g. CI) could not
  // reach. Trust the directory rather than dropping them.
  const emitted = new Set(nodes.map((node) => node.id));
  for (const c of list) {
    if (probedUrls.has(c.url)) continue;
    if (!c.sources.some((s) => s.kind === "mint-directory")) continue;
    // An offline alias must never overwrite a live mint or add a second set of edges.
    const id = `mint:${c.pubkey ?? mintSlug(c.url)}`;
    if (emitted.has(id)) continue;
    emitted.add(id);
    const software = implementationToNode(c.implementation, softwareAliases);
    addMint(
      id,
      c.name ?? new URL(c.url).host,
      c.url,
      normalizeNetwork(c.network) ?? (/testnut|test\./i.test(c.url) ? "testnet" : undefined),
      software,
      c.version,
      c.nuts ?? [],
      dedupeSources([...c.sources]),
      {},
      { kind: "mint-directory", ref: c.url },
      c.softwareSource,
      { software: c.implementation, softwareVersion: c.version, units: c.units, uptime: c.uptime },
    );
  }

  dq.add({
    code: "MINT_DISCOVERY_SUMMARY",
    severity: "info",
    subject: "mints",
    detail: `${nodes.length} mints: ${byPubkey.size} probed live, ${nodes.length - byPubkey.size} trusted from the directory (from ${list.length} candidates).`,
  });

  // Keep probing a mint that has gone quiet for a while, then let it go: a URL
  // that has not answered in FORGET_AFTER_DAYS is dropped from the list.
  const now = nowIso();
  const lastAnswered: Record<string, string> = {};
  const forgotten: string[] = [];
  const liveUrls = nodes.map((n) => n.url).filter((u): u is string => Boolean(u));
  const candidatesToKeep = new Set(
    [...known, ...liveUrls].map(normalizeMintUrl).filter((u): u is string => Boolean(u)),
  );
  for (const u of [...candidatesToKeep].sort()) {
    // A URL first met before answers were dated gets the benefit of the doubt from today.
    const last = probedUrls.has(u) ? now : (knownFile.last_answered?.[u] ?? now);
    if (attempted.has(u) && (Date.parse(now) - Date.parse(last)) / 86_400_000 > FORGET_AFTER_DAYS) forgotten.push(u);
    else lastAnswered[u] = last;
  }
  if (forgotten.length) {
    dq.add({
      code: "KNOWN_MINT_FORGOTTEN",
      severity: "info",
      subject: "known-mints",
      detail: `Stopped probing ${forgotten.length} mint(s) silent for over ${FORGET_AFTER_DAYS} days: ${forgotten.slice(0, 5).join(", ")}.`,
      suggestion: "A source that still lists one will bring it back.",
    });
  }
  const allUrls = Object.keys(lastAnswered);
  if (persistMints) await writeJson(knownPath, { updated: now, count: allUrls.length, urls: allUrls, last_answered: lastAnswered });

  return { nodes, edges, candidates: list.length, probed: attempted.size, live: nodes.length };
}

/** Stable id fragment for a mint we could not probe (no pubkey): its host and path. */
function mintSlug(url: string): string {
  try {
    const u = new URL(url);
    return u.host.toLowerCase() + u.pathname.replace(/\/+$/, "");
  } catch {
    return url.replace(/[^a-z0-9.]/gi, "");
  }
}

function announcementToCandidate(a: MintAnnouncement): Candidate {  return {
    url: a.url,
    pubkey: a.pubkey?.toLowerCase(),
    network: a.network,
    name: a.name,
    nuts: a.nuts,
    sources: [{ kind: "nostr", ref: "kind:38172" }],
  };
}

interface MintDirectoryRecord {
  url: string;
  pubkey?: string;
  units?: string[];
  name?: string;
  implementation?: string;
  version?: string;
  nuts?: number[];
  status?: string;
}

async function loadMintDirectory(
  sourcesFile: SourcesFile,
  dq: DataQualityLog,
  refresh: boolean,
  add: (c: Candidate) => void,
): Promise<void> {
  const url = sourcesFile.mint_directory?.json_url;
  if (!url) return;
  const recs = await fetchJson<MintDirectoryRecord[]>(url, { refresh });
  if (!Array.isArray(recs)) {
    dq.add({
      code: "MINT_DIRECTORY",
      severity: "warn",
      subject: "mint-directory",
      detail: `Could not fetch ${url}.`,
    });
    return;
  }
  let added = 0;
  for (const r of recs) {
    if (!r.url || (r.status ?? "online") !== "online") continue;
    add({
      url: r.url,
      pubkey: r.pubkey,
      units: directoryUnits(r.units),
      name: r.name,
      implementation: r.implementation,
      version: r.version,
      softwareSource: { kind: "mint-directory", url },
      nuts: r.nuts,
      sources: [{ kind: "mint-directory", ref: url }],
    });
    added++;
  }
  dq.add({
    code: "MINT_DIRECTORY",
    severity: "info",
    subject: "mint-directory",
    detail: `Loaded ${added} online mints from the directory.`,
  });
}

/** Map a directory-reported implementation string to a software node. */
function implementationToNode(
  impl: string | undefined,
  softwareAliases: Array<{ id: string; aliases: string[] }>,
): string | undefined {
  if (!impl) return undefined;
  const s = impl.toLowerCase();
  const declared = matchSoftwareAlias(s, softwareAliases);
  if (declared) return declared;
  if (s.includes("cdk-mintd")) return "cashubtc/cdk-mintd";
  if (s.includes("cdk")) return "cashubtc/cdk";
  if (s.includes("nutmix")) return "lescuer97/nutmix";
  return undefined;
}

/**
 * Weak software detection from /v1/info name/version. Most mints do not report
 * their implementation, so `runs` edges are sparse -- a documented gap.
 */
function detectSoftware(
  text: string | undefined,
  softwareAliases: Array<{ id: string; aliases: string[] }>,
): string | undefined {
  const s = (text ?? "").toLowerCase();
  const declared = matchSoftwareAlias(s, softwareAliases);
  if (declared) return declared;
  if (s.includes("cdk") || s.includes("mintd")) return "cashubtc/cdk-mintd";
  if (s.includes("nutmix")) return "lescuer97/nutmix";
  return undefined;
}

/** Facet software aliases win over the built-in heuristics. */
function matchSoftwareAlias(
  haystack: string,
  softwareAliases: Array<{ id: string; aliases: string[] }>,
): string | undefined {
  for (const entry of softwareAliases) {
    if (entry.aliases.some((alias) => haystack.includes(alias.toLowerCase()))) {
      return entry.id;
    }
  }
  return undefined;
}

function dedupeSources(sources: SourceRef[]): SourceRef[] {
  const seen = new Set<string>();
  const out: SourceRef[] = [];
  for (const s of sources) {
    const key = `${s.kind}|${s.ref ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}
