import { compareVersions, parseVersion } from "../../site/range.js";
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
 */

export interface Implementation {
  id: string;
  name: string;
  node?: string;
  /** names a mint may report in NUT-06 for this implementation, lowercase */
  reports: string[];
}

export interface CatalogueChange {
  id: string;
  title: string;
  nuts?: string[];
  kind?: string;
  summary?: string;
  lets_you_drop?: string;
  spec?: string;
  since?: Record<string, { version: string; evidence?: string }>;
  confirmed?: boolean;
}

export interface Catalogue {
  implementations: Implementation[];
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
  }>;
  edges: Array<{ from: string; type: string; sources?: Array<{ ref?: string; kind?: string }> }>;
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
  mints: number;
  changes: ChangeCoverage[];
}

export async function loadCatalogue(): Promise<Catalogue> {
  const file = await readYaml<Partial<Catalogue>>(path("ontology", "changes.yaml"));
  return {
    implementations: (file.implementations ?? []).map((i) => ({
      ...i,
      reports: (i.reports ?? []).map((r) => r.toLowerCase()),
    })),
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
  const since = change.since?.[impl.id]?.version;
  if (!since) return { verdict: "unknown", reason: `no release of ${impl.name} is recorded for this change` };
  const running = parseVersion(mint.version);
  const first = parseVersion(since);
  if (!running || !first) return { verdict: "unknown", reason: "reports no usable version" };
  return { verdict: compareVersions(running, first) >= 0 ? "has" : "lacks" };
}

function tally(mints: ReportedMint[], change: CatalogueChange, implementations: Implementation[]) {
  const lacks: MintVerdict[] = [];
  const unknown: MintVerdict[] = [];
  let has = 0;
  for (const m of mints) {
    const { verdict, reason } = judge(m, change, implementations);
    if (verdict === "has") has++;
    else (verdict === "lacks" ? lacks : unknown).push({ ...m, ...(reason ? { reason } : {}) });
  }
  const byName = (a: MintVerdict, b: MintVerdict): number => a.name.localeCompare(b.name);
  return { has, lacks: lacks.sort(byName), unknown: unknown.sort(byName) };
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
  const mints = reportedMints(graph);
  const earlier = snapshots
    .filter((s) => s.date < today)
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((s) => ({ date: s.date, mints: reportedMints(s) }));

  const changes = catalogue.changes.map((change): ChangeCoverage => {
    const now = tally(mints, change, catalogue.implementations);
    const judged = now.has + now.lacks.length;
    const history = [
      ...earlier.map((s) => {
        const t = tally(s.mints, change, catalogue.implementations);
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
      counts: { has: now.has, lacks: now.lacks.length, unknown: now.unknown.length, total: mints.length },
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
    mints: mints.length,
    changes,
  };
}
