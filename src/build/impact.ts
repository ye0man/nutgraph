import type { DependencyScope, Graph, Node, SemverLag } from "../schema.js";

/**
 * Release impact: for each library, who depends on it, on which version, and
 * who is reached only through something else. Published as data/impact.json and
 * used by the CLI and site/impact.html.
 */

export interface Dependent {
  id: string;
  name: string;
  type: Node["type"];
  url?: string;
  stars?: number;
  last_commit?: string;
  /** committed to within a year, and neither archived nor marked unmaintained */
  active: boolean;
  scope: DependencyScope;
  registry: string;
  package: string;
  range: string;
  latest?: string;
  lag: SemverLag;
  accepts_latest?: boolean;
  /** the version its lockfile pins: what it ships, as opposed to what `range` allows */
  resolved?: string;
  superseded_by?: string;
  manifest_url?: string;
}

export interface IndirectDependent {
  id: string;
  name: string;
  type: Node["type"];
  active: boolean;
  /** ids between the library and this project, nearest the library first */
  via: string[];
}

export interface LibraryImpact {
  id: string;
  name: string;
  type: Node["type"];
  url?: string;
  /** newest release of each package dependents declare, most-used first */
  packages: Array<{ registry: string; name: string; latest?: string; dependents: number; superseded_by?: string }>;
  counts: { direct: number; active: number; indirect: number; forks: number } & Record<SemverLag, number>;
  dependents: Dependent[];
  indirect: IndirectDependent[];
  forks: Array<{ id: string; name: string; active: boolean; version?: string }>;
}

export interface ImpactReport {
  schema_version: string;
  generated_at: string;
  libraries: LibraryImpact[];
}

const ACTIVE_DAYS = 365;
const RISK: Record<SemverLag, number> = {
  behind_major: 0,
  behind_minor: 1,
  behind_patch: 1.5,
  unknown: 2,
  ahead: 3,
  up_to_date: 4,
};

export function buildImpact(graph: Graph): ImpactReport {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const asOf = Date.parse(graph.generated_at);
  const isActive = (n: Node): boolean => {
    if (n.status === "archived" || n.status === "unmaintained" || n.linkage === "repo_unavailable") return false;
    const t = Date.parse(n.metrics.last_commit ?? "");
    return !Number.isNaN(t) && (asOf - t) / 86_400_000 <= ACTIVE_DAYS;
  };

  const usedBy = new Map<string, Graph["edges"]>();
  const forkedBy = new Map<string, Graph["edges"]>();
  for (const e of graph.edges) {
    const index = e.type === "depends_on" ? usedBy : e.type === "fork_of" ? forkedBy : undefined;
    if (index) (index.get(e.to) ?? index.set(e.to, []).get(e.to)!).push(e);
  }

  const libraries: LibraryImpact[] = [];
  for (const [id, edges] of usedBy) {
    const lib = byId.get(id);
    if (!lib) continue;

    const dependents: Dependent[] = edges.map((e) => {
      const n = byId.get(e.from)!;
      const lead = e.packages![0]!;
      return {
        id: n.id,
        name: n.name,
        type: n.type,
        url: n.url,
        stars: n.metrics.stars,
        last_commit: n.metrics.last_commit,
        active: isActive(n),
        scope: lead.scope,
        registry: lead.registry,
        package: lead.name,
        range: lead.range,
        latest: lead.latest,
        lag: lead.lag,
        accepts_latest: lead.accepts_latest,
        resolved: lead.resolved,
        superseded_by: lead.superseded_by,
        manifest_url: e.sources.find((s) => s.ref === lead.manifest)?.url,
      };
    });
    dependents.sort(
      (a, b) =>
        Number(b.active) - Number(a.active) || RISK[a.lag] - RISK[b.lag] || (b.stars ?? 0) - (a.stars ?? 0),
    );

    const indirect = reachThrough(id, usedBy).map(({ id: to, via }) => {
      const n = byId.get(to)!;
      return { id: n.id, name: n.name, type: n.type, active: isActive(n), via };
    });
    indirect.sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));

    const packages = new Map<string, LibraryImpact["packages"][number]>();
    for (const e of edges) {
      for (const name of new Set(e.packages!.map((p) => `${p.registry}|${p.name}`))) {
        const p = e.packages!.find((x) => `${x.registry}|${x.name}` === name)!;
        const row = packages.get(name) ?? {
          registry: p.registry,
          name: p.name,
          latest: p.latest,
          dependents: 0,
          superseded_by: p.superseded_by,
        };
        row.dependents++;
        packages.set(name, row);
      }
    }

    const lag = (l: SemverLag): number => dependents.filter((d) => d.lag === l).length;
    const forks = (forkedBy.get(id) ?? []).map((e) => {
      const n = byId.get(e.from)!;
      return { id: n.id, name: n.name, active: isActive(n), version: e.declared_range };
    });
    libraries.push({
      id,
      name: lib.name,
      type: lib.type,
      url: lib.url,
      packages: [...packages.values()].sort((a, b) => b.dependents - a.dependents),
      counts: {
        direct: dependents.length,
        active: dependents.filter((d) => d.active).length,
        indirect: indirect.length,
        forks: forks.length,
        behind_major: lag("behind_major"),
        behind_minor: lag("behind_minor"),
        behind_patch: lag("behind_patch"),
        up_to_date: lag("up_to_date"),
        ahead: lag("ahead"),
        unknown: lag("unknown"),
      },
      dependents,
      indirect,
      forks,
    });
  }
  libraries.sort((a, b) => b.counts.direct - a.counts.direct || a.id.localeCompare(b.id));
  return { schema_version: graph.schema_version, generated_at: graph.generated_at, libraries };
}

/** Projects reached only through another dependent, with the shortest path to each. */
function reachThrough(id: string, usedBy: Map<string, Graph["edges"]>): Array<{ id: string; via: string[] }> {
  const direct = (usedBy.get(id) ?? []).map((e) => e.from);
  const seen = new Set([id, ...direct]);
  const out: Array<{ id: string; via: string[] }> = [];
  let frontier = direct.map((d) => ({ id: d, via: [] as string[] }));
  while (frontier.length) {
    const next: typeof frontier = [];
    for (const at of frontier) {
      for (const e of usedBy.get(at.id) ?? []) {
        // A container image or test dependency does not pass a release on.
        if (seen.has(e.from) || e.packages![0]!.scope !== "runtime") continue;
        seen.add(e.from);
        next.push({ id: e.from, via: [...at.via, at.id] });
      }
    }
    out.push(...next);
    frontier = next;
  }
  return out;
}
