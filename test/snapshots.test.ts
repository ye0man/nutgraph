import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildChangelog, diffGraphs, loadSnapshots } from "../src/build/changelog.js";
import { reportedMints } from "../src/build/compat.js";
import { decode, encode, slim, slimAll } from "../src/build/snapshots.js";

const graph = (version: string, range: string) => ({
  schema_version: "1.3.0",
  generated_at: "2026-01-02T03:00:00.000Z",
  nodes: [
    { id: "o/lib", type: "core_lib", name: "lib", status: "active", description: "dropped", metrics: { stars: 9 } },
    { id: "o/app", type: "wallet", name: "app", status: "active", linkage: "dependency" },
    { id: "mint:ab", type: "mint_instance", name: "M", status: "active", sources: [{ kind: "mint-probe" }], software: "Nutshell", software_version: version },
    { id: "mint:old", type: "mint_instance", name: "Old", status: "active", sources: [{ kind: "mint-probe" }] },
  ],
  edges: [
    { from: "o/app", to: "o/lib", type: "depends_on", declared_range: range, latest_at_build: "2.0.0", packages: [{ name: "@o/lib", range }], sources: [{ kind: "manifest" }] },
    { from: "mint:old", to: "o/lib", type: "runs", sources: [{ kind: "mint-probe", ref: "version Nutshell/0.20.0" }] },
    { from: "o/app", to: "NUT-07", type: "implements", sources: [] },
  ],
});

test("a slim snapshot keeps what comparisons read, and nothing else", () => {
  const text = encode(slim(graph("0.22.1", "^1.0.0")));
  // One row per line, so a night's change is a few lines in a diff.
  assert.equal(text.split("\n").filter((l) => l.startsWith("[\"")).length, 4 + 2);
  assert.ok(!text.includes("dropped") && !text.includes("stars") && !text.includes("implements"));

  const back = decode("2026-01-02", JSON.parse(text))!;
  assert.equal(back.schema_version, "1.3.0");
  assert.deepEqual(back.nodes[1], { id: "o/app", type: "wallet", name: "app", status: "active", linkage: "dependency" });
  assert.deepEqual(back.edges[0], {
    from: "o/app", to: "o/lib", type: "depends_on", declared_range: "^1.0.0", latest_at_build: "2.0.0", packages: [{ name: "@o/lib" }],
  });
  // A mint's version survives both ways it has been stored.
  assert.deepEqual(reportedMints(back).map((m) => `${m.software} ${m.version}`), ["Nutshell 0.22.1", "Nutshell 0.20.0"]);
});

test("a full graph and its slim form produce the same changelog", () => {
  const before = graph("0.22.0", "^1.0.0");
  const after = graph("0.22.1", "^2.0.0");
  const full = [decode("2026-01-01", before)!, decode("2026-01-02", after)!];
  const slimmed = [
    decode("2026-01-01", JSON.parse(encode(slim(before))))!,
    decode("2026-01-02", JSON.parse(encode(slim(after))))!,
  ];
  const log = (s: typeof full) => buildChangelog(s, "2026-01-02T00:00:00Z", "1").days;
  assert.deepEqual(log(slimmed), log(full));
  assert.equal(log(slimmed)[0]!.events[0]!.text, "app moved lib from ^1.0.0 to ^2.0.0.");
});

test("something that is not a snapshot is not read as one", () => {
  assert.equal(decode("2026-01-01", { nodes: "x" }), undefined);
  assert.equal(decode("2026-01-01", null), undefined);
});

test("only a mint's first successful probe generates news after compaction", () => {
  const id = "mint:" + "a".repeat(64);
  const snapshot = (day: string, probed: boolean) => {
    const sources = [{ kind: "directory" }];
    if (probed) sources.push({ kind: "mint-probe" });
    const nodes = [{ id, type: "mint_instance", name: "Mint", sources }];
    return decode("2026-01-" + day, JSON.parse(encode(slim({ nodes, edges: [] }))))!;
  };
  const listed = snapshot("01", false);
  const answered = snapshot("02", true);
  assert.deepEqual(diffGraphs({ date: "2025-12-31", nodes: [], edges: [] }, listed), []);
  assert.deepEqual(diffGraphs(listed, answered).map((e) => e.kind), ["mint_seen"]);
  const log = buildChangelog([listed, answered, snapshot("03", false), snapshot("04", true)], "2026-01-04", "1");
  assert.equal(log.days.flatMap((d) => d.events).filter((e) => e.kind === "mint_seen").length, 1);
});

test("unsupported formats, invalid headers and malformed rows are rejected", () => {
  const good = slim(graph("0.22.1", "^1"));
  for (const bad of [
    { ...good, snapshot: 3 }, { ...good, node_fields: undefined }, { ...good, edge_fields: ["from", "to"] },
    { ...good, node_fields: ["id", "type", "name", "id"] }, { ...good, nodes: [["x", "app"]] },
    { ...good, nodes: [["x", "app", "Name", null, null, null, null, "1"]] },
    { ...good, edges: [[null, "y", "depends_on"]] }, { ...good, edges: [["x", "y", 4]] },
    { nodes: good.nodes, edges: good.edges }, { nodes: [{ id: "x" }], edges: [] },
  ]) assert.equal(decode("2026-01-01", bad), undefined);
});

test("migration checks every file before writing and is safe to repeat", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nutgraph-snapshots-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = join(dir, "2026-01-01.json");
  const next = join(dir, "2026-01-02.json");
  const full = JSON.stringify(graph("0.22.1", "^1"));
  const future = JSON.stringify({ snapshot: 3, nodes: [], edges: [] });
  await writeFile(first, full);
  await writeFile(next, future);
  await assert.rejects(slimAll(dir), /unsupported snapshot/);
  assert.equal(await readFile(first, "utf8"), full);
  assert.equal(await readFile(next, "utf8"), future);
  assert.equal((await loadSnapshots(dir)).snapshots.length, 1);
  await writeFile(next, encode(slim(graph("0.23.0", "^2"))));
  assert.equal((await slimAll(dir)).converted, 1);
  assert.equal((await slimAll(dir)).converted, 0);
  assert.equal((await loadSnapshots(dir)).snapshots.length, 2);
});

test("a snapshot retains the distinction between a live mint and a directory version", () => {
  const g = graph("0.22.1", "^1");
  g.edges.push({ from: "mint:ab", to: "o/lib", type: "runs", sources: [{ kind: "directory", ref: "version Nutshell/0.22.1" }] });
  const snapshot = decode("2026-01-02", JSON.parse(encode(slim(g))))!;
  assert.deepEqual(reportedMints(snapshot), reportedMints(g));
  assert.equal(reportedMints(snapshot)[0]?.version, undefined);
  assert.equal(reportedMints(snapshot)[1]?.version, "0.20.0");
});

test("a snapshot keeps what each project's lockfile pins and whether it ships with the dependency", () => {
  const full = {
    schema_version: "1.3.0",
    nodes: [{ id: "a", type: "wallet", name: "A" }, { id: "lib", type: "core_lib", name: "Lib" }],
    edges: [{ from: "a", to: "lib", type: "depends_on", declared_range: "^3.0.0", resolved_version: "3.4.1", packages: [{ name: "lib", scope: "runtime" }] }],
  };
  const back = decode("2026-01-01", JSON.parse(encode(slim(full))))!;
  assert.equal(back.edges[0]!.resolved_version, "3.4.1");
  assert.equal(back.edges[0]!.packages?.[0]?.scope, "runtime");
});
