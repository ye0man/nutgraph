import { acceptsVersion, compareVersions, parseVersion, rangeFloor } from "../../site/range.js";
import { parseMintVersion } from "../ingest/mints/probe.js";
import { path, readYaml } from "../util.js";

/**
 * "Can I drop the compatibility code yet?" For each protocol change in
 * ontology/changes.yaml, how many live mints run a release that has it.
 * Published as data/compat.json and shown on site/compat.html.
 *
 * Every mint counts once. A mint is judged from the version it reports, never
 * probed for the feature: asking for a quote to see its fields would create an
 * invoice on someone else's server every night.
 *
 * A change can wait on the other side instead (`waits_on: wallets`): a mint
 * keeping an old path alive for wallets that have not upgraded. Then the count
 * is of active projects, each judged by the release of a wallet library it
 * ships: the version its lockfile pins, else what its declared range allows.
 * And some old code waits on data nobody can count (`waits_on: data`: tokens
 * already issued, keysets still in service). Those are listed, never scored.
 */

export type WaitsOn = "mints" | "wallets" | "data";

/** A wallet library projects build on, for changes that wait on wallets. */
export interface Library {
  id: string;
  name: string;
  /** its node in the graph */
  node: string;
  /** whose version syntax its ranges use: npm | crates | pypi */
  registry?: string;
}

export interface Implementation {
  id: string;
  name: string;
  node?: string;
  /** names a mint may report in NUT-06 for this implementation, lowercase */
  reports: string[];
}

/** When one implementation got a change. */
export interface Since {
  /** the first release that has it */
  version?: string;
  /** First compatible prerelease on a later release line that received the change separately. */
  prerelease?: string;
  /** merged, but in no release yet: everything running this implementation lacks it */
  unreleased?: boolean;
  /** this implementation never had the old behaviour, so there is nothing to wait for */
  not_affected?: boolean;
  evidence?: string;
  note?: string;
}

/** A verdict that follows from the catalogue alone, whatever version is running. */
function settled(since: Since | undefined): { verdict: Verdict } | undefined {
  if (since?.not_affected) return { verdict: "has" };
  if (since?.unreleased) return { verdict: "lacks" };
  return undefined;
}

export interface CatalogueChange {
  id: string;
  title: string;
  nuts?: string[];
  kind?: string;
  summary?: string;
  lets_you_drop?: string;
  spec?: string;
  since?: Record<string, Since>;
  confirmed?: boolean;
  /** who has to catch up before the old path can go; mints when absent */
  waits_on?: WaitsOn;
  /** for `waits_on: data`: why no share can be computed */
  not_measurable?: string;
}

export interface Catalogue {
  implementations: Implementation[];
  libraries?: Library[];
  guideline: { share: number; days: number };
  changes: CatalogueChange[];
}

/** The parts of a graph or snapshot this reads; older snapshots lack the mint fields. */
export interface MintSource {
  nodes: Array<{
    id: string;
    type: string;
    name: string;
    url?: string;
    sources?: Array<{ kind: string }>;
    software?: string;
    software_version?: string;
    status?: string;
  }>;
  edges: Array<{
    from: string;
    to?: string;
    type: string;
    declared_range?: string;
    resolved_version?: string;
    packages?: Array<{ name?: string; scope?: string; registry?: string }>;
    sources?: Array<{ ref?: string; kind?: string }>;
  }>;
}

export type Verdict = "has" | "lacks" | "unknown";

export interface MintVerdict {
  id: string;
  name: string;
  software?: string;
  version?: string;
  /** why it cannot be judged, when it cannot */
  reason?: string;
}

export interface ChangeCoverage extends CatalogueChange {
  counts: { has: number; lacks: number; unknown: number; total: number };
  /** has / (has + lacks); absent when no mint can be judged */
  share?: number;
  lacks: MintVerdict[];
  unknown: MintVerdict[];
  /** coverage on each earlier build, oldest first */
  history: Array<{ date: string; has: number; judged: number }>;
  /** first day of the current unbroken run at or above the guideline share */
  above_since?: string;
  /** the guideline is met: above the share for at least the required days */
  threshold_met: boolean;
  /** Coverage is sustained and a maintainer has confirmed the release thresholds. */
  safe: boolean;
}

export interface CompatReport {
  schema_version: string;
  generated_at: string;
  guideline: Catalogue["guideline"];
  implementations: Implementation[];
  libraries: Library[];
  mints: number;
  /** active projects that ship with a tracked wallet library */
  wallets: number;
  changes: ChangeCoverage[];
}

export async function loadCatalogue(): Promise<Catalogue> {
  const file = await readYaml<Partial<Catalogue>>(path("ontology", "changes.yaml"));
  return {
    implementations: (file.implementations ?? []).map((i) => ({
      ...i,
      reports: (i.reports ?? []).map((r) => r.toLowerCase()),
    })),
    libraries: file.libraries ?? [],
    guideline: { share: file.guideline?.share ?? 0.95, days: file.guideline?.days ?? 30 },
    changes: file.changes ?? [],
  };
}

interface ReportedMint {
  id: string;
  name: string;
  software?: string;
  version?: string;
}

/** What each mint says it runs. Snapshots from before the fields existed carry it on the `runs` edge. */
export function reportedMints(graph: MintSource): ReportedMint[] {
  const fromEdge = new Map<string, string>();
  const directoryVersions = new Set<string>();
  for (const e of graph.edges) {
    if (e.type !== "runs") continue;
    const source = e.sources?.[0]?.kind;
    if (source === "directory" || source === "mint-directory") {
      directoryVersions.add(e.from);
      continue;
    }
    const raw = e.sources?.[0]?.ref?.match(/^version (.+)/)?.[1];
    if (raw) fromEdge.set(e.from, raw);
  }
  return graph.nodes
    .filter((n) => n.type === "mint_instance" && n.sources?.some((s) => s.kind === "mint-probe"))
    .map((n) => {
      // A mint can answer /v1/info without disclosing its version.
      if (directoryVersions.has(n.id)) return { id: n.id, name: n.name };
      const parsed = n.software || n.software_version ? undefined : parseMintVersion(fromEdge.get(n.id));
      return {
        id: n.id,
        name: n.name,
        software: n.software ?? parsed?.software,
        version: n.software_version ?? parsed?.version,
      };
    });
}

/** Does this mint's reported version include the change? */
export function judge(
  mint: ReportedMint,
  change: CatalogueChange,
  implementations: Implementation[],
): { verdict: Verdict; reason?: string } {
  if (!mint.software) return { verdict: "unknown", reason: "does not say what it runs" };
  const impl = implementations.find((i) => i.reports.includes(mint.software!.toLowerCase()));
  if (!impl) return { verdict: "unknown", reason: `${mint.software} is not a tracked implementation` };
  const fixed = settled(change.since?.[impl.id]);
  if (fixed) return fixed;
  const since = change.since?.[impl.id]?.version;
  if (!since) return { verdict: "unknown", reason: `no release of ${impl.name} is recorded for this change` };
  const running = parseVersion(mint.version);
  const first = parseVersion(since);
  if (!running || !first) return { verdict: "unknown", reason: "reports no usable version" };
  return { verdict: compareVersions(running, first) >= 0 ? "has" : "lacks" };
}

/** One library a project ships with: what its lockfile pins, else the range it declares. */
export interface LibraryUse {
  library: Library;
  resolved?: string;
  range?: string;
  /** whose version syntax the range uses, when the edge says */
  registry?: string;
}
export interface ReportedWallet {
  id: string;
  name: string;
  uses: LibraryUse[];
}

/** Kinds of project that talk to a mint through a wallet library. */
const WALLET_SIDE = new Set(["wallet", "app", "tool"]);

/** Active projects that ship with a tracked wallet library, and at which version. */
export function reportedWallets(graph: MintSource, libraries: Library[]): ReportedWallet[] {
  const byNode = new Map(libraries.map((l) => [l.node.toLowerCase(), l]));
  const uses = new Map<string, LibraryUse[]>();
  for (const e of graph.edges) {
    const library = e.type === "depends_on" && e.to ? byNode.get(e.to.toLowerCase()) : undefined;
    if (!library) continue;
    // Snapshots from before the scope was kept cannot tell a test dependency apart; they count.
    const scope = e.packages?.[0]?.scope;
    if (scope && scope !== "runtime") continue;
    const list = uses.get(e.from) ?? uses.set(e.from, []).get(e.from)!;
    const registry = e.packages?.[0]?.registry ?? library.registry;
    list.push({ library, ...(registry ? { registry } : {}), ...(e.resolved_version ? { resolved: e.resolved_version } : {}), ...(e.declared_range ? { range: e.declared_range } : {}) });
  }
  return graph.nodes
    .filter((n) => WALLET_SIDE.has(n.type) && (n.status ?? "active") === "active" && uses.has(n.id))
    .map((n) => ({ id: n.id, name: n.name, uses: uses.get(n.id)! }));
}

/** Does the release of this library that a project ships include the change? */
function judgeUse(use: LibraryUse, change: CatalogueChange): { verdict: Verdict; reason?: string } {
  const fixed = settled(change.since?.[use.library.id]);
  if (fixed) return fixed;
  const since = change.since?.[use.library.id]?.version;
  const first = parseVersion(since);
  if (!since || !first) return { verdict: "unknown", reason: `no release of ${use.library.name} is recorded for this change` };
  const preview = change.since?.[use.library.id]?.prerelease;
  const cutoff = parseVersion(preview);
  const threshold = (v: typeof first) =>
    cutoff && v.pre.length && v.major === cutoff.major && v.minor === cutoff.minor && v.patch === cutoff.patch
      ? cutoff : first;
  const pin = parseVersion(use.resolved);
  if (pin) return { verdict: compareVersions(pin, threshold(pin)) >= 0 ? "has" : "lacks" };
  if (!use.range) return { verdict: "unknown", reason: "declares no version" };
  // An OR range is conclusive only when every alternative gives the same answer.
  const alternatives = use.range.split("||").map((part): Verdict => {
    const floor = rangeFloor(part, use.registry);
    if (!floor) return "unknown";
    const required = threshold(floor);
    if (compareVersions(floor, required) >= 0) return "has";
    return acceptsVersion(part, required === cutoff ? preview : since, use.registry) === false ? "lacks" : "unknown";
  });
  if (alternatives.every((v) => v === "has")) return { verdict: "has" };
  if (alternatives.every((v) => v === "lacks")) return { verdict: "lacks" };
  if (!rangeFloor(use.range, use.registry)) return { verdict: "unknown", reason: `its version (${use.range}) is not a release` };
  return { verdict: "unknown", reason: `${use.range} allows releases with and without it, and no lockfile says which` };
}

/** A project that ships with several tracked libraries has the change only if all of them do. */
export function judgeWallet(
  wallet: ReportedWallet,
  change: CatalogueChange,
): { verdict: Verdict; reason?: string; use: LibraryUse } {
  const verdicts = wallet.uses.map((use) => ({ ...judgeUse(use, change), use }));
  // The library that decides the verdict is the one worth naming.
  return verdicts.find((v) => v.verdict === "lacks") ?? verdicts.find((v) => v.verdict === "unknown") ?? verdicts[0]!;
}

/** The people a change waits on, each in the shape the report lists them. */
interface Population {
  mints: ReportedMint[];
  wallets: ReportedWallet[];
}

function tally(population: Population, change: CatalogueChange, catalogue: Catalogue) {
  const lacks: MintVerdict[] = [];
  const unknown: MintVerdict[] = [];
  let has = 0;
  let total = 0;
  const count = (subject: MintVerdict, { verdict, reason }: { verdict: Verdict; reason?: string }): void => {
    total++;
    if (verdict === "has") has++;
    else (verdict === "lacks" ? lacks : unknown).push({ ...subject, ...(reason ? { reason } : {}) });
  };
  if (change.waits_on === "wallets") {
    for (const w of population.wallets) {
      const { use, ...verdict } = judgeWallet(w, change);
      count({ id: w.id, name: w.name, software: use.library.name, version: use.resolved ?? use.range }, verdict);
    }
  } else if (change.waits_on !== "data") {
    for (const m of population.mints) count(m, judge(m, change, catalogue.implementations));
  }
  const byName = (a: MintVerdict, b: MintVerdict): number => a.name.localeCompare(b.name);
  return { has, total, lacks: lacks.sort(byName), unknown: unknown.sort(byName) };
}

const DAY = 86_400_000;

/**
 * Coverage of every catalogued change today, with its history from earlier
 * builds. `snapshots` are dated graphs, any order; today's may be among them.
 */
export function buildCompat(
  graph: MintSource,
  catalogue: Catalogue,
  snapshots: Array<MintSource & { date: string }>,
  generatedAt: string,
  schemaVersion: string,
): CompatReport {
  const today = generatedAt.slice(0, 10);
  const libraries = catalogue.libraries ?? [];
  const people = (g: MintSource): Population => ({ mints: reportedMints(g), wallets: reportedWallets(g, libraries) });
  const current = people(graph);
  const earlier = snapshots
    .filter((s) => s.date < today)
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((s) => ({ date: s.date, ...people(s) }));

  const changes = catalogue.changes.map((change): ChangeCoverage => {
    const now = tally(current, change, catalogue);
    const judged = now.has + now.lacks.length;
    const history = change.waits_on === "data" ? [] : [
      ...earlier.map((s) => {
        const t = tally(s, change, catalogue);
        return { date: s.date, has: t.has, judged: t.has + t.lacks.length };
      }),
      { date: today, has: now.has, judged },
    ];

    // Walk back from today while coverage holds; the run starts where it stops.
    let aboveSince: string | undefined;
    for (let i = history.length - 1; i >= 0; i--) {
      const h = history[i]!;
      if (aboveSince && Date.parse(aboveSince) - Date.parse(h.date) !== DAY) break;
      if (!h.judged || h.has / h.judged < catalogue.guideline.share) break;
      aboveSince = h.date;
    }
    const heldDays = aboveSince ? (Date.parse(today) - Date.parse(aboveSince)) / DAY : 0;
    const thresholdMet = Boolean(aboveSince) && heldDays >= catalogue.guideline.days;

    return {
      ...change,
      waits_on: change.waits_on ?? "mints",
      counts: { has: now.has, lacks: now.lacks.length, unknown: now.unknown.length, total: now.total },
      ...(judged ? { share: Math.round((now.has / judged) * 1000) / 1000 } : {}),
      lacks: now.lacks,
      unknown: now.unknown,
      history,
      ...(aboveSince ? { above_since: aboveSince } : {}),
      threshold_met: thresholdMet,
      safe: thresholdMet && change.confirmed === true,
    };
  });

  return {
    schema_version: schemaVersion,
    generated_at: generatedAt,
    guideline: catalogue.guideline,
    implementations: catalogue.implementations,
    libraries,
    mints: current.mints.length,
    wallets: current.wallets.length,
    changes,
  };
}
