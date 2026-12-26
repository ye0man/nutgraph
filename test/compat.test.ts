import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCompat, judge, judgeWallet, loadCatalogue, reportedMints, type Catalogue, type MintSource } from "../src/build/compat.js";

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

// ---- changes that wait on wallets, and ones nobody can count -------------------

const libraries = [{ id: "cashu-ts", name: "cashu-ts", node: "o/cashu-ts", registry: "npm" }];
const walletSide: Catalogue = {
  ...catalogue,
  libraries,
  changes: [{ id: "w", title: "W", waits_on: "wallets", confirmed: true, since: { "cashu-ts": { version: "3.2.0" } } }],
};
const project = (id: string, type = "wallet", status = "active") => ({ id, type, name: id, status });
const uses = (from: string, declared_range?: string, resolved_version?: string, scope = "runtime") => ({
  from, to: "o/cashu-ts", type: "depends_on", declared_range, resolved_version, packages: [{ scope }],
});

test("a project is judged by its lockfile pin, else by what its range allows", () => {
  const g: MintSource = {
    nodes: [project("pinned-new"), project("pinned-old"), project("floor-new"), project("capped-old"), project("open"), project("branch")],
    edges: [
      uses("pinned-new", "^3.0.0", "3.4.1"),
      uses("pinned-old", "^3.0.0", "3.1.0"),
      uses("floor-new", "^3.2.0"),
      uses("capped-old", "~3.1.0"),
      uses("open", "^3.0.0"),
      uses("branch", "git:main"),
    ],
  };
  const c = buildCompat(g, walletSide, [], "2026-01-02T00:00:00Z", "1").changes[0]!;
  assert.equal(c.waits_on, "wallets");
  assert.deepEqual(c.counts, { has: 2, lacks: 2, unknown: 2, total: 6 });
  assert.deepEqual(c.lacks.map((m) => m.id), ["capped-old", "pinned-old"]);
  assert.equal(c.lacks.find((m) => m.id === "pinned-old")?.version, "3.1.0");
  assert.match(c.unknown.find((m) => m.id === "open")?.reason ?? "", /no lockfile/);
  assert.equal(c.share, 0.5);
});

test("only active projects that ship with the library are counted", () => {
  const g: MintSource = {
    nodes: [project("app", "app"), project("dead", "wallet", "unmaintained"), project("tests-only"), project("lib", "library"), project("none")],
    edges: [uses("app", "^3.2.0"), uses("dead", "^3.2.0"), uses("tests-only", "^3.2.0", undefined, "dev"), uses("lib", "^3.2.0")],
  };
  const report = buildCompat(g, walletSide, [], "2026-01-02T00:00:00Z", "1");
  assert.equal(report.wallets, 1);
  assert.equal(report.changes[0]!.counts.total, 1);
});

test("a change that waits on data in the wild is listed without a score", () => {
  const data: Catalogue = { ...catalogue, changes: [{ id: "d", title: "D", waits_on: "data", not_measurable: "old tokens" }] };
  const c = buildCompat(graph(mint("a", "Nutshell", "0.21.0")), data, [], "2026-01-02T00:00:00Z", "1").changes[0]!;
  assert.deepEqual(c.counts, { has: 0, lacks: 0, unknown: 0, total: 0 });
  assert.equal(c.share, undefined);
  assert.deepEqual(c.history, []);
  assert.equal(c.safe, false);
});

test("an unreleased change is lacked by every mint of that implementation; an unaffected one has it", () => {
  const flags: Catalogue = { ...catalogue, changes: [{ id: "f", title: "F", since: { nutshell: { not_affected: true }, "cdk-mintd": { unreleased: true } } }] };
  const c = buildCompat(graph(mint("a", "Nutshell", "0.1.0"), mint("b", "cdk-mintd", "9.9.9"), mint("c", "Nutshell")), flags, [], "2026-01-02T00:00:00Z", "1").changes[0]!;
  assert.deepEqual(c.counts, { has: 2, lacks: 1, unknown: 0, total: 3 });
  assert.equal(c.lacks[0]!.id, "b");
});

test("a project on two libraries is listed under the one that holds it back", () => {
  const two: Catalogue = {
    ...walletSide,
    libraries: [...libraries, { id: "coco", name: "coco", node: "o/coco", registry: "npm" }],
    changes: [{ id: "w", title: "W", waits_on: "wallets", since: { "cashu-ts": { version: "3.2.0" }, coco: { version: "2.0.0" } } }],
  };
  const g: MintSource = {
    nodes: [project("both")],
    edges: [uses("both", "^4.0.0", "4.13.1"), { ...uses("both", "^1.0.0", "1.1.2"), to: "o/coco" }],
  };
  const c = buildCompat(g, two, [], "2026-01-02T00:00:00Z", "1").changes[0]!;
  assert.deepEqual([c.lacks[0]?.software, c.lacks[0]?.version], ["coco", "1.1.2"]);
});

test("cashu-ts prereleases have their own quote signature cutoff", async () => {
  const change = (await loadCatalogue()).changes.find((c) => c.id === "quote-signature-message-wallets")!;
  const check = (range: string, resolved?: string) => judgeWallet({
    id: "w", name: "wallet", uses: [{ library: libraries[0]!, registry: "npm", range, resolved }],
  }, change).verdict;
  assert.equal(check("^4.7.0", "5.0.0-rc.2"), "lacks");
  assert.equal(check("5.0.0-rc.2"), "lacks");
  assert.equal(check("^5.0.0-rc.2"), "unknown");
  assert.equal(check("5.0.0-rc.3"), "has");
  assert.equal(check("5.0.0"), "has");
  assert.equal(check("4.7.0"), "has");
});

test("every alternative must agree before an unpinned wallet can be judged", () => {
  const check = (range: string) => judgeWallet({
    id: "w", name: "wallet", uses: [{ library: libraries[0]!, registry: "npm", range }],
  }, walletSide.changes[0]!).verdict;
  assert.equal(check("^3.0.0 || ^4.0.0"), "unknown");
  assert.equal(check("^4.0.0 || 2.0.0"), "unknown");
  assert.equal(check("^3.2.0 || ^4.0.0"), "has");
  assert.equal(check("^2.0.0 || ~3.1.0"), "lacks");
});
