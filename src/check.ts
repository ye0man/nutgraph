import type { DqIssue } from "./data-quality.js";
import { Graph } from "./schema.js";

/**
 * The publish gate. A nightly job that cannot tell "nothing changed" from
 * "nothing was read" will happily republish old or gutted data, so a build that
 * fails any of these is not written and the previous version stays live.
 */

/** Just enough of the previous graph to compare against, whatever its schema version. */
export interface PreviousGraph {
  nodes: Array<{ type: string; id?: string; category?: string }>;
  edges: Array<{ type: string }>;
}

const DAY = 86_400_000;

export const LIMITS = {
  /** some project in an ecosystem this size commits every day or two */
  maxActivityAgeDays: 5,
  /** a source we cannot refetch for this long is an outage, not a blip */
  maxStaleHours: 72,
  minMetadataCoverage: 0.9,
  /** largest believable night-to-night loss, for groups of at least `minGroup` */
  maxShrink: 0.2,
  minGroup: 10,
};

export function checkGraph(
  graph: unknown,
  previous: PreviousGraph | undefined,
  issues: readonly DqIssue[],
  now = Date.now(),
): string[] {
  const parsed = Graph.safeParse(graph);
  if (!parsed.success) {
    return parsed.error.issues.slice(0, 10).map((i) => `schema: ${i.path.join(".")}: ${i.message}`);
  }
  const g = parsed.data;
  const problems: string[] = [];

  const ids = new Set(g.nodes.map((n) => n.id));
  if (ids.size !== g.nodes.length) problems.push(`${g.nodes.length - ids.size} duplicate node id(s)`);
  if (!ids.has("spec")) problems.push("the spec node is missing");
  const dangling = g.edges.filter((e) => !ids.has(e.from) || !ids.has(e.to));
  if (dangling.length) {
    problems.push(`${dangling.length} edge(s) point at missing nodes, e.g. ${dangling[0]!.from} -> ${dangling[0]!.to}`);
  }
  const lost = g.nodes.filter((n) => n.primary_parent && !ids.has(n.primary_parent));
  if (lost.length) problems.push(`${lost.length} node(s) have a missing parent, e.g. ${lost[0]!.id}`);

  for (const i of issues) {
    if (i.severity === "error") problems.push(`${i.code}: ${i.subject}: ${i.detail}`);
  }

  const f = g.freshness;
  const activityAge = f.newest_activity ? (now - Date.parse(f.newest_activity)) / DAY : Infinity;
  if (activityAge > LIMITS.maxActivityAgeDays) {
    problems.push(
      `newest commit on any project is ${f.newest_activity ?? "unknown"}; the inputs look frozen`,
    );
  }
  if (f.max_stale_hours > LIMITS.maxStaleHours) {
    problems.push(`a source could not be refreshed for ${f.max_stale_hours}h (see STALE_SOURCE)`);
  }
  if (f.metadata_coverage < LIMITS.minMetadataCoverage) {
    problems.push(`only ${Math.round(f.metadata_coverage * 100)}% of repos could be read`);
  }

  if (previous) {
    // Compare the NIP-60/61 section under the same taxonomy on both sides.
    // A missing wallet still counts as a loss, even during the migration.
    const section = "Wallets - Nostr NIP-60/61 support";
    const apps = new Set(g.nodes.filter((n) => n.type === "app" && n.category === section).map((n) => n.id));
    const baseline = previous.nodes.map((n) =>
      n.type === "wallet" && n.category === section && n.id && apps.has(n.id) ? { ...n, type: "app" } : n,
    );
    problems.push(...shrinkage("node", baseline, g.nodes), ...shrinkage("edge", previous.edges, g.edges));
  }
  return problems;
}

function shrinkage(what: string, before: Array<{ type: string }>, after: Array<{ type: string }>): string[] {
  const tally = (xs: Array<{ type: string }>): Map<string, number> => {
    const m = new Map<string, number>();
    for (const x of xs) m.set(x.type, (m.get(x.type) ?? 0) + 1);
    return m;
  };
  const now = tally(after);
  return [...tally(before)]
    .filter(([type, n]) => n >= LIMITS.minGroup && (now.get(type) ?? 0) < n * (1 - LIMITS.maxShrink))
    .map(([type, n]) => `${type} ${what}s fell from ${n} to ${now.get(type) ?? 0}`);
}
