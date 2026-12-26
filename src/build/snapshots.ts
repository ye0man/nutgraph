import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { path, readJson, writeText } from "../util.js";

/**
 * A snapshot is what one night's graph looked like, kept so that later builds
 * can say what changed (changelog.ts) and how coverage moved (compat.ts).
 *
 * It holds only what those comparisons read, as rows rather than objects, one
 * row per line: about a twentieth the size of the full graph, and a night's
 * difference still shows up as a few changed lines in a diff. The full graph
 * for any date is in the git history of site/graph.json.
 */

export const NODE_FIELDS = ["id", "type", "name", "status", "linkage", "software", "software_version"] as const;
export const EDGE_FIELDS = ["from", "to", "type", "declared_range", "latest_at_build", "package", "version"] as const;
/** Edges a comparison reads: who depends on what at which version, and what each mint runs. */
const KEPT_EDGES = new Set(["depends_on", "runs"]);

export interface SnapNode {
  sources?: Array<{ kind: string }>;
  id: string;
  type: string;
  name: string;
  status?: string;
  linkage?: string;
  software?: string;
  software_version?: string;
}
export interface SnapEdge {
  from: string;
  to: string;
  type: string;
  declared_range?: string;
  latest_at_build?: string;
  packages?: Array<{ name: string }>;
  sources?: Array<{ ref?: string }>;
}
export interface Snapshot {
  date: string;
  schema_version?: string;
  nodes: SnapNode[];
  edges: SnapEdge[];
}

type Row = Array<string | null>;
interface SlimFile {
  snapshot: 2;
  schema_version?: string;
  generated_at?: string;
  node_fields: string[];
  nodes: Row[];
  edge_fields: string[];
  edges: Row[];
}
/** A graph as it was written before snapshots were slimmed: nodes and edges as objects. */
interface FullFile {
  schema_version?: string;
  generated_at?: string;
  nodes: Array<Record<string, unknown>>;
  edges: Array<Record<string, unknown>>;
}

const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
/** Rows end at their last value: most nodes have no software, most edges no version. */
const trim = (row: Row): Row => {
  let end = row.length;
  while (end > 0 && row[end - 1] === null) end--;
  return row.slice(0, end);
};

/** The version a mint reports, as older graphs carried it: a note on the `runs` edge. */
const runsVersion = (e: Record<string, unknown>): string | null => {
  const ref = (e.sources as Array<{ ref?: string }> | undefined)?.[0]?.ref;
  return text(ref?.match(/^version (.+)/)?.[1]);
};

/** Reduce a graph (or an old full snapshot) to the rows a comparison needs. */
export function slim(graph: FullFile): SlimFile {
  return {
    snapshot: 2,
    schema_version: graph.schema_version,
    generated_at: graph.generated_at,
    node_fields: [...NODE_FIELDS],
    nodes: graph.nodes.map((n) => trim(NODE_FIELDS.map((f) => text(n[f])))),
    edge_fields: [...EDGE_FIELDS],
    edges: graph.edges
      .filter((e) => KEPT_EDGES.has(String(e.type)))
      .map((e) =>
        trim([
          text(e.from),
          text(e.to),
          text(e.type),
          text(e.declared_range),
          text(e.latest_at_build),
          text((e.packages as Array<{ name?: string }> | undefined)?.[0]?.name),
          e.type === "runs" ? runsVersion(e) : null,
        ]),
      ),
  };
}

/** One row per line, so git stores a night as a small delta and a diff reads as a list of changes. */
export function encode(file: SlimFile): string {
  const rows = (list: Row[]): string => (list.length ? `[\n${list.map((r) => JSON.stringify(r)).join(",\n")}\n]` : "[]");
  return (
    `{"snapshot":2,"schema_version":${JSON.stringify(file.schema_version ?? null)},"generated_at":${JSON.stringify(file.generated_at ?? null)},\n` +
    `"node_fields":${JSON.stringify(file.node_fields)},\n"nodes":${rows(file.nodes)},\n` +
    `"edge_fields":${JSON.stringify(file.edge_fields)},\n"edges":${rows(file.edges)}}\n`
  );
}

/** Read either format back into the objects the comparisons work on. */
export function decode(date: string, raw: unknown): Snapshot | undefined {
  const any = raw as { snapshot?: number; schema_version?: string; nodes?: unknown; edges?: unknown } | null;
  if (!Array.isArray(any?.nodes) || !Array.isArray(any?.edges)) return undefined;
  if (any.snapshot !== 2) {
    // A full graph from before snapshots were slimmed.
    return { date, schema_version: any.schema_version, nodes: any.nodes as SnapNode[], edges: any.edges as SnapEdge[] };
  }
  const file = raw as SlimFile;
  const unpack = (fields: string[], row: Row): Record<string, string> => {
    const out: Record<string, string> = {};
    fields.forEach((f, i) => {
      const v = row[i];
      if (v !== null && v !== undefined) out[f] = v;
    });
    return out;
  };
  const nodes = (file.nodes as Row[]).map((r) => unpack(file.node_fields ?? [], r) as unknown as SnapNode);
  const edges = (file.edges as Row[]).map((r): SnapEdge => {
    const e = unpack(file.edge_fields ?? [], r);
    return {
      from: e.from!,
      to: e.to!,
      type: e.type!,
      ...(e.declared_range ? { declared_range: e.declared_range } : {}),
      ...(e.latest_at_build ? { latest_at_build: e.latest_at_build } : {}),
      ...(e.package ? { packages: [{ name: e.package }] } : {}),
      ...(e.version ? { sources: [{ ref: `version ${e.version}` }] } : {}),
    };
  });
  return { date, schema_version: file.schema_version ?? undefined, nodes, edges };
}

const DATED = /^\d{4}-\d{2}-\d{2}\.json$/;

export async function snapshotFiles(dir = path("snapshots")): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((f) => DATED.test(f)).sort();
  } catch {
    return [];
  }
}

export async function writeSnapshot(graph: FullFile & { generated_at: string }, dir = path("snapshots")): Promise<void> {
  await writeText(join(dir, `${graph.generated_at.slice(0, 10)}.json`), encode(slim(graph)));
}

/** Rewrite every full-graph snapshot on disk in the slim format. Returns how many were converted. */
export async function slimAll(dir = path("snapshots")): Promise<{ converted: number; before: number; after: number }> {
  let converted = 0;
  let before = 0;
  let after = 0;
  for (const f of await snapshotFiles(dir)) {
    const raw = await readJson<FullFile & { snapshot?: number }>(join(dir, f));
    if (raw.snapshot === 2 || !Array.isArray(raw.nodes)) continue;
    const out = encode(slim(raw));
    before += JSON.stringify(raw, null, 2).length;
    after += out.length;
    await writeText(join(dir, f), out);
    converted++;
  }
  return { converted, before, after };
}
