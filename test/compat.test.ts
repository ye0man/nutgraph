import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCompat, judge, reportedMints, type Catalogue, type MintSource } from "../src/build/compat.js";

const catalogue: Catalogue = {
  implementations: [
    { id: "nutshell", name: "Nutshell", reports: ["nutshell"] },
    { id: "cdk-mintd", name: "cdk-mintd", reports: ["cdk-mintd"] },
  ],
  guideline: { share: 0.75, days: 2 },
  changes: [{ id: "x", title: "X", confirmed: true, since: { nutshell: { version: "0.20.2" } } }],
};
const change = catalogue.changes[0]!;
const mint = (id: string, software?: string, software_version?: string) => ({
  id, type: "mint_instance", name: id, software, software_version, sources: [{ kind: "mint-probe" }],
});
const graph = (...nodes: MintSource["nodes"]): MintSource => ({ nodes, edges: [] });

test("a missing build breaks the coverage streak", () => {
  const current = graph(mint("mint:a", "Nutshell", "0.22.0"));
  const history = ["2026-01-01", "2026-01-31"].map((date) => ({ date, ...current }));
  const c = buildCompat(current, catalogue, history, "2026-02-01T00:00:00Z", "1").changes[0]!;
  assert.equal(c.above_since, "2026-01-31");
  assert.equal(c.safe, false);
});

test("meeting the coverage threshold still requires maintainer confirmation", () => {
  const current = graph(mint("mint:a", "Nutshell", "0.22.0"));
  const history = ["2026-01-01", "2026-01-02"].map((date) => ({ date, ...current }));
  for (const confirmed of [false, undefined]) {
    const pending = { ...catalogue, changes: [{ ...change, confirmed }] };
    const c = buildCompat(current, pending, history, "2026-01-03T00:00:00Z", "1").changes[0]!;
    assert.equal(c.safe, false);
    assert.equal(c.threshold_met, true);
  }
});

test("a mint is judged by the version it reports, and by nothing else", () => {
  const verdict = (software?: string, version?: string) =>
    judge({ id: "m", name: "m", software, version }, change, catalogue.implementations).verdict;
  assert.equal(verdict("Nutshell", "0.20.2"), "has");
  assert.equal(verdict("nutshell", "0.22.1"), "has");
  assert.equal(verdict("Nutshell", "0.20.1"), "lacks");
  // A fork is not assumed to follow upstream's numbering.
  assert.equal(verdict("Nutshell-CF", "0.0"), "unknown");
  // Tracked, but no release recorded for this change: unknown, never "has".
  assert.equal(verdict("cdk-mintd", "0.18.8"), "unknown");
  assert.equal(verdict("Nutshell", undefined), "unknown");
  assert.equal(verdict(undefined, "0.22.1"), "unknown");
});

test("older snapshots carry the version on the runs edge", () => {
  const old: MintSource = {
    nodes: [mint("mint:a"), mint("mint:b", "cdk-mintd", "0.18.0")],
    edges: [
      { from: "mint:a", type: "runs", sources: [{ ref: "version Nutshell/0.21.0" }] },
      { from: "mint:b", type: "runs", sources: [{ ref: "version Nutshell/0.1.0" }] },
    ],
  };
  assert.deepEqual(reportedMints(old), [
    { id: "mint:a", name: "mint:a", software: "Nutshell", version: "0.21.0" },
    // The node's own fields win where they exist.
    { id: "mint:b", name: "mint:b", software: "cdk-mintd", version: "0.18.0" },
  ]);
});

test("share leaves out mints that cannot be judged; safe needs the share to hold", () => {
  const has = mint("mint:new", "Nutshell", "0.22.0");
  const lacks = mint("mint:old", "Nutshell", "0.19.0");
  const fork = mint("mint:fork", "Nutshell-CF", "0.0");
  const day = (date: string, ...nodes: MintSource["nodes"]) => ({ date, ...graph(...nodes) });

  const report = buildCompat(
    graph(has, has, has, lacks, fork),
    catalogue,
    [day("2026-01-01", has, lacks), day("2026-01-02", has, has, has, lacks), day("2026-01-03", has, has, has, lacks)],
    "2026-01-04T05:00:00Z",
    "1",
  );
  const [c] = report.changes;
  assert.deepEqual(c!.counts, { has: 3, lacks: 1, unknown: 1, total: 5 });
  assert.equal(c!.share, 0.75);
  assert.deepEqual(c!.lacks.map((m) => m.id), ["mint:old"]);
  assert.match(c!.unknown[0]!.reason!, /not a tracked implementation/);
  assert.deepEqual(c!.history.map((h) => `${h.has}/${h.judged}`), ["1/2", "3/4", "3/4", "3/4"]);
  // 50% on the 1st breaks the run; it has held from the 2nd, which is the 2 days required.
  assert.equal(c!.above_since, "2026-01-02");
  assert.equal(c!.safe, true);

  const early = buildCompat(graph(has, has, has, lacks), catalogue, [day("2026-01-03", has, lacks)], "2026-01-04T05:00:00Z", "1");
  assert.equal(early.changes[0]!.above_since, "2026-01-04");
  assert.equal(early.changes[0]!.safe, false);
});

test("directory-only observations cannot establish or extend a coverage streak", () => {
  const live = mint("mint:a", "Nutshell", "0.22.0");
  const listed = { ...live, sources: [{ kind: "mint-directory" }] };
  const history = ["2026-01-01", "2026-01-02"].map((date) => ({ date, ...graph(listed) }));
  for (const today of [graph(listed), graph(live)]) {
    const report = buildCompat(today, catalogue, history, "2026-01-03T00:00:00Z", "1");
    const result = report.changes[0]!;
    assert.equal(result.history[0]?.judged, 0);
    assert.equal(result.threshold_met, false);
    assert.equal(result.safe, false);
  }
  assert.equal(reportedMints(graph(listed)).length, 0);
  assert.equal(reportedMints(graph({ ...listed, sources: undefined })).length, 0);
});

test("a successful probe with only a directory version is live but unjudged", () => {
  for (const kind of ["directory", "mint-directory"]) {
    const g = graph(mint("mint:a", "Nutshell", "0.22.0"));
    g.edges.push({ from: "mint:a", type: "runs", sources: [{ kind, ref: "version Nutshell/0.22.0" }] });
    const report = buildCompat(g, catalogue, [], "2026-01-01T00:00:00Z", "1");
    assert.equal(report.mints, 1);
    assert.deepEqual(report.changes[0]?.counts, { has: 0, lacks: 0, unknown: 1, total: 1 });
  }
});
