import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BULK, buildChangelog, diffGraphs, loadSnapshots, renderFeed, type Snapshot } from "../src/build/changelog.js";

const node = (id: string, type = "wallet", extra: object = {}) => ({ id, type, name: id, status: "active", ...extra });
const dep = (from: string, to: string, range: string, latest: string, pkg = to) => ({
  from, to, type: "depends_on", declared_range: range, latest_at_build: latest, packages: [{ name: pkg }],
});
const snap = (date: string, nodes: Snapshot["nodes"], edges: Snapshot["edges"] = [], schema_version = "1"): Snapshot => ({
  date, schema_version, nodes, edges,
});
const kinds = (events: Array<{ kind: string }>) => events.map((e) => e.kind);

test("a bump, a release and a new project each become one sentence", () => {
  const before = snap("d1", [node("lib", "core_lib"), node("a"), node("b")], [
    dep("a", "lib", "^1.0.0", "1.2.0", "@x/lib"),
    dep("b", "lib", "^1.0.0", "1.2.0", "lib-legacy"),
  ]);
  const after = snap("d2", [node("lib", "core_lib"), node("a"), node("b"), node("c", "app")], [
    dep("a", "lib", "^2.0.0", "2.0.0", "@x/lib"),
    dep("b", "lib", "^1.0.0", "2.0.0", "lib-legacy"),
    dep("c", "lib", "^2.0.0", "2.0.0", "@x/lib"),
  ]);
  const events = diffGraphs(before, after);
  // One release although two package names report it; no dependency_added for the new project.
  assert.deepEqual(kinds(events), ["release", "project_added", "range_changed"]);
  assert.equal(events[0]!.text, "lib released 2.0.0 (was 1.2.0).");
  assert.equal(events[1]!.text, "New app: c.");
  assert.equal(events[2]!.text, "a moved lib from ^1.0.0 to ^2.0.0.");
});

test("dropped dependencies and status changes are reported; unknown status is not", () => {
  const before = snap("d1", [node("lib", "core_lib"), node("a"), node("b", "app", { status: "unknown" })], [dep("a", "lib", "^1", "1.0.0")]);
  const after = snap("d2", [node("lib", "core_lib"), node("a", "wallet", { status: "archived" }), node("b", "app")]);
  assert.deepEqual(
    diffGraphs(before, after).map((e) => e.text),
    ["a no longer depends on lib.", "a is now archived (was active)."],
  );
});

test("a project that comes back under a new id on the same night is not news", () => {
  const before = snap("d1", [node("old/bey", "wallet", { name: "Bey Wallet" }), node("x/gone", "app", { name: "Gone" })]);
  const after = snap("d2", [node("new/bey", "wallet", { name: "Bey Wallet" })]);
  assert.deepEqual(diffGraphs(before, after).map((e) => e.text), ["Gone is no longer listed."]);
});

test("an unreadable repo and its recovery do not imply dependency changes", () => {
  const lib = node("lib", "core_lib");
  const read = snap("d1", [lib, node("a")], [dep("a", "lib", "^1", "1.0.0")]);
  for (const linkage of ["repo_unavailable", "not_checked"]) {
    const missing = snap("d2", [lib, node("a", "wallet", { linkage })]);
    assert.deepEqual(diffGraphs(read, missing), []);
    assert.deepEqual(diffGraphs(missing, read), []);
  }
  const empty = snap("d2", [lib, node("a", "wallet", { linkage: "no_cashu_dependency" })]);
  assert.deepEqual(kinds(diffGraphs(read, empty)), ["dependency_removed"]);
  assert.deepEqual(kinds(diffGraphs(empty, read)), ["dependency_added"]);
});

test("only forward version changes announce a release", () => {
  const build = (v: string) => snap("d", [node("lib", "core_lib"), node("a")], [dep("a", "lib", "^1", v)]);
  for (const v of ["1.0.0", "2.0.0-rc.1", "v2.0.0", "latest"]) {
    assert.deepEqual(diffGraphs(build("2.0.0"), build(v)), [], v);
  }
  assert.deepEqual(kinds(diffGraphs(build("2.0.0-rc.1"), build("2.0.0"))), ["release"]);
  assert.deepEqual(kinds(diffGraphs(build("2.9.0"), build("2.10.0"))), ["release"]);
});

test("a pubkey from a directory is announced only when its first probe succeeds", () => {
  const id = "mint:" + "02" + "ab".repeat(32);
  const listed = node(id, "mint_instance", { sources: [{ kind: "mint-directory" }] });
  const live = node(id, "mint_instance", { sources: [{ kind: "mint-probe" }] });
  const log = buildChangelog([
    snap("d1", []), snap("d2", [listed]), snap("d3", [live]), snap("d4", [listed]), snap("d5", [live]),
  ], "d5", "1");
  assert.deepEqual(log.days.map((d) => [d.date, kinds(d.events)]), [["d3", ["mint_seen"]]]);
});

test("a mint is announced once, however often it drops out", () => {
  const mint = node("mint:" + "ab".repeat(33), "mint_instance", { name: "M", sources: [{ kind: "mint-probe" }] });
  const unprobed = node("mint:example.com", "mint_instance");
  const log = buildChangelog(
    [snap("2026-01-01", []), snap("2026-01-02", [mint, unprobed]), snap("2026-01-03", []), snap("2026-01-04", [mint])],
    "2026-01-04T00:00:00Z",
    "1",
  );
  assert.deepEqual(log.days.map((d) => [d.date, d.since, d.events.map((e) => e.text)]), [
    ["2026-01-02", "2026-01-01", ["New mint: M."]],
  ]);
});

test("a flood of one kind is folded into a single line; a schema change is noted", () => {
  const many = Array.from({ length: BULK + 1 }, (_, i) => node(`p/${String(i).padStart(2, "0")}`, "app"));
  const log = buildChangelog([snap("2026-01-01", [], [], "1"), snap("2026-01-02", many, [], "2")], "2026-01-02T00:00:00Z", "2");
  const [day] = log.days;
  assert.equal(day!.events.length, 1);
  assert.equal(day!.events[0]!.count, BULK + 1);
  assert.equal(day!.events[0]!.id, undefined);
  assert.match(day!.events[0]!.text, /^26 projects were added, including p\/00, p\/01, p\/02\./);
  assert.match(day!.note!, /changed how it reads/);
});

test("a mint last seen before the comparison window is not new", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nutgraph-history-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const probe = { sources: [{ kind: "mint-probe" }] };
  const old = node("mint:" + "ab".repeat(33), "mint_instance", probe);
  const fresh = node("mint:" + "cd".repeat(33), "mint_instance", probe);
  const listed = { ...fresh, sources: [{ kind: "mint-directory" }] };
  for (let i = 0; i <= 120; i++) {
    const date = new Date(Date.UTC(2025, 0, i + 1)).toISOString().slice(0, 10);
    const nodes = i === 0 ? [old, listed] : i === 120 ? [old, fresh] : [];
    await writeFile(join(dir, date + ".json"), JSON.stringify(snap(date, nodes)));
  }
  const { snapshots, earlierMints } = await loadSnapshots(dir);
  assert.equal(snapshots.length, 120);
  const log = buildChangelog(snapshots, "2025-05-01T00:00:00Z", "1", earlierMints);
  assert.deepEqual(log.days.flatMap((d) => d.events.map((e) => e.id)), [fresh.id]);
});

test("Atom counts folded changes and includes the schema note", () => {
  const many = Array.from({ length: BULK + 1 }, (_, i) => node("app/" + i));
  const log = buildChangelog(
    [snap("2026-01-01", []), snap("2026-01-02", [...many, node("NUT-01", "nut")], [], "2")],
    "2026-01-02T00:00:00Z", "2",
  );
  const feed = renderFeed(log, "https://example.org/");
  assert.match(feed, /<title>2026-01-02: 27 changes in the Cashu ecosystem<\/title>/);
  assert.match(feed, /nutgraph changed how it reads its sources/);
});

test("the feed has one escaped entry per day", () => {
  const log = buildChangelog(
    [snap("2026-01-01", []), snap("2026-01-02", [node("a/b", "app", { name: "Tom & <Jerry>" })])],
    "2026-01-02T03:00:00Z",
    "1",
  );
  const feed = renderFeed(log, "https://example.org/");
  assert.equal(feed.match(/<entry>/g)?.length, 1);
  assert.match(feed, /<title>2026-01-02: 1 change in the Cashu ecosystem<\/title>/);
  assert.match(feed, /New app: Tom &amp;amp; &amp;lt;Jerry&amp;gt;\./);
  assert.doesNotMatch(feed, /<Jerry>/);
});
