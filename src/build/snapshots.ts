import { z } from "zod";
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

export const NODE_FIELDS = ["id", "type", "name", "status", "linkage", "software", "software_version", "probed"] as const;
export const EDGE_FIELDS = ["from", "to", "type", "declared_range", "latest_at_build", "package", "version", "version_source", "resolved", "scope"] as const;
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
  packages?: Array<{ name: string; scope?: string }>;
  resolved_version?: string;
  sources?: Array<{ ref?: string; kind?: string }>;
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
    nodes: graph.nodes.map((n) => {
      // Directory listings alone are not evidence that a mint ever answered.
      const probed = n.type === "mint_instance" && Array.isArray(n.sources) &&
        n.sources.some((source) => source?.kind === "mint-probe");
      return trim(NODE_FIELDS.map((f) => f === "probed" ? (probed ? "1" : null) : text(n[f])));
    }),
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
          e.type === "runs" ? text((e.sources as SnapEdge["sources"])?.[0]?.kind) : null,
          // What the project's lockfile pins, and whether it ships with the dependency at all.
          text(e.resolved_version),
          text((e.packages as Array<{ scope?: string }> | undefined)?.[0]?.scope),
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

// Only unversioned object graphs are eligible for migration. Validate the
// fields comparisons consume without depending on today's full graph schema.
const required = z.string().min(1);
const optional = z.string().nullish();
const legacy = z.object({
  snapshot: z.undefined(),
  schema_version: z.string().optional(),
  generated_at: z.string().optional(),
  nodes: z.array(z.object({
    id: required, type: required, name: required, status: optional, linkage: optional,
    software: optional, software_version: optional,
    sources: z.array(z.object({ kind: required })).optional(),
  })),
  edges: z.array(z.object({
    from: required, to: required, type: required, declared_range: optional, latest_at_build: optional,
    packages: z.array(z.object({ name: required })).optional(),
    sources: z.array(z.object({ ref: optional, kind: required.optional() })).optional(),
  })),
});

function validRows(fields: string[], rows: Row[], expected: readonly string[]): boolean {
  if (!Array.isArray(fields) || !Array.isArray(rows) || new Set(fields).size !== fields.length ||
      fields.some((f) => !expected.includes(f)) || !expected.slice(0, 3).every((f) => fields.includes(f))) return false;
  const keys = expected.slice(0, 3).map((f) => fields.indexOf(f));
  const probe = fields.indexOf("probed");
  return rows.every((row) => Array.isArray(row) && row.length <= fields.length &&
    row.every((v) => v === null || typeof v === "string") && keys.every((i) => !!row[i]) &&
    (row[probe] == null || (row[probe] === "1" && row[fields.indexOf("type")] === "mint_instance")));
}

/** Read either format back into the objects the comparisons work on. */
export function decode(date: string, raw: unknown): Snapshot | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  if (!("snapshot" in raw)) {
    if (!legacy.safeParse(raw).success) return undefined;
    const graph = raw as Snapshot;
    return { date, schema_version: graph.schema_version, nodes: graph.nodes, edges: graph.edges };
  }
  if (raw.snapshot !== 2) return undefined;
  const file = raw as SlimFile;
  if ((file.schema_version != null && typeof file.schema_version !== "string") ||
      !validRows(file.node_fields, file.nodes, NODE_FIELDS) ||
      !validRows(file.edge_fields, file.edges, EDGE_FIELDS)) return undefined;

  const unpack = (fields: string[], row: Row): Record<string, string> => {
    const out: Record<string, string> = {};
    fields.forEach((f, i) => {
      const v = row[i];
      if (v !== null && v !== undefined) out[f] = v;
    });
    return out;
  };
  const nodes = file.nodes.map((row): SnapNode => {
    const { probed, ...node } = unpack(file.node_fields, row);
    return {
      ...node, id: node.id!, type: node.type!, name: node.name!,
      ...(probed === "1" ? { sources: [{ kind: "mint-probe" }] } : {}),
    };
  });
  const edges = file.edges.map((row): SnapEdge => {
    const e = unpack(file.edge_fields, row);
    return {
      from: e.from!,
      to: e.to!,
      type: e.type!,
      ...(e.declared_range ? { declared_range: e.declared_range } : {}),
      ...(e.latest_at_build ? { latest_at_build: e.latest_at_build } : {}),
      ...(e.package ? { packages: [{ name: e.package, ...(e.scope ? { scope: e.scope } : {}) }] } : {}),
      ...(e.resolved ? { resolved_version: e.resolved } : {}),
      ...(e.version || e.version_source ? {
        sources: [{
          ...(e.version ? { ref: `version ${e.version}` } : {}),
          ...(e.version_source ? { kind: e.version_source } : {}),
        }],
      } : {}),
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
  const pending = new Map<string, string>();
  let before = 0;
  let after = 0;
  for (const f of await snapshotFiles(dir)) {
    const raw = await readJson<FullFile & { snapshot?: number }>(join(dir, f));
    if (!decode(f.slice(0, 10), raw)) throw new Error("Invalid or unsupported snapshot: " + f);
    if (raw.snapshot === 2) continue;
    const out = encode(slim(raw));
    before += JSON.stringify(raw, null, 2).length;
    after += out.length;
    pending.set(f, out);
  }
  // Check the whole directory before replacing any historical data.
  for (const [f, out] of pending) await writeText(join(dir, f), out);
  return { converted: pending.size, before, after };
}
