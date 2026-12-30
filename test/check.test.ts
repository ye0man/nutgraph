import assert from "node:assert/strict";
import { readdir, readFile, utimes } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { buildImpact } from "../src/build/impact.js";
import { checkGraph } from "../src/check.js";
import { DataQualityLog } from "../src/data-quality.js";
import { measureFreshness } from "../src/build/graph.js";
import { SCHEMA_VERSION, type Edge, type Graph, Node } from "../src/schema.js";
import { CACHE_DIR, fetchResult, fetchStats } from "../src/util.js";

const NOW = Date.parse("2026-12-15T00:00:00Z");
const node = (id: string, type: Node["type"], last_commit = "2026-12-14T00:00:00Z"): Node =>
  Node.parse({ id, type, name: id, status: "active", metrics: { last_commit } });
const uses = (from: string, to: string, scope: "runtime" | "service" = "runtime"): Edge => ({
  from, to, type: "depends_on", scope: [scope], sources: [], confidence: 1, lag: "behind_major",
  packages: [{ registry: "npm", name: to, range: "^1", scope, manifest: "package.json", lag: "behind_major" }],
});
function graph(nodes: Node[], edges: Edge[] = [], freshness: Partial<Graph["freshness"]> = {}): Graph {
  return {
    schema_version: SCHEMA_VERSION,
    generated_at: new Date(NOW).toISOString(),
    freshness: { newest_activity: "2026-12-14T00:00:00Z", stale_requests: 0, max_stale_hours: 0, metadata_coverage: 1, ...freshness },
    counts: { nodes: nodes.length, edges: edges.length, by_type: {} },
    nodes,
    edges,
  };
}
const spec = node("spec", "spec");
const check = (g: unknown, prev?: Graph) => checkGraph(g, prev, [], NOW);

test("a healthy graph passes", () => {
  assert.deepEqual(check(graph([spec, node("a/b", "app")])), []);
});

test("only retained Nostr wallet IDs count as reclassified during the app migration", () => {
  const wallets = Array.from({ length: 20 }, (_, i) => ({
    ...node("w/" + i, "wallet"), category: i < 6 ? "Wallets - Nostr NIP-60/61 support" : "Wallets",
  }));
  const before = graph([spec, ...wallets]);
  const migrated = wallets.map((n, i) => i < 6 ? { ...n, type: "app" as const } : n);
  assert.deepEqual(check(graph([spec, ...migrated]), before), []);
  assert.match(check(graph([spec, ...wallets.slice(6)]), before)[0]!, /wallet nodes are gone/);
  assert.match(check(graph([spec, ...migrated.slice(0, 10)]), before)[0]!, /wallet nodes are gone/);
});

test("reclassifying projects is not losing them", () => {
  const wallets = (n: number, type: Node["type"] = "wallet") => Array.from({ length: n }, (_, i) => node(`w/${i}`, type));
  const before = graph([spec, ...wallets(100)]);
  // Thirty wallets become apps: every project is still there.
  const retyped = graph([spec, ...wallets(100).map((n, i) => (i < 30 ? { ...n, type: "app" as const } : n))]);
  assert.deepEqual(check(retyped, before), []);
  // Thirty wallets vanish: that is a loss, whatever else was added.
  const lost = graph([spec, ...wallets(100).slice(30), ...Array.from({ length: 40 }, (_, i) => node(`new/${i}`, "wallet"))]);
  assert.match(check(lost, before)[0]!, /30 of 100 wallet nodes are gone/);
  // A previous graph with no ids falls back to comparing counts.
  const old = { nodes: wallets(100).map((n) => ({ type: n.type })), edges: [] };
  assert.match(checkGraph(graph([spec, ...wallets(50)]), old, [], NOW)[0]!, /wallet nodes fell from 100 to 50/);
});

test("frozen inputs are refused, even though the file is new", () => {
  // The real failure: generated nightly until December from October's cache.
  const [problem] = check(graph([spec], [], { newest_activity: "2026-10-09T12:02:17Z" }));
  assert.match(problem!, /frozen/);
});

test("outages, shrinkage, dangling edges and bad shapes are refused", () => {
  assert.match(check(graph([spec], [], { metadata_coverage: 0.5 }))[0]!, /50% of repos/);
  assert.match(check(graph([spec], [], { max_stale_hours: 100 }))[0]!, /100h/);
  assert.match(check(graph([spec], [uses("spec", "ghost")]))[0]!, /missing nodes/);
  assert.match(check({ ...graph([spec]), nodes: [{ id: 1 }] })[0]!, /schema/);
  const apps = (n: number) => Array.from({ length: n }, (_, i) => node(`a/${i}`, "app"));
  assert.match(check(graph([spec, ...apps(50)]), graph([spec, ...apps(100)]))[0]!, /50 of 100 app nodes are gone, e\.g\. a\/50/);
  assert.deepEqual(check(graph([spec, ...apps(95)]), graph([spec, ...apps(100)])), []);
  const broken = checkGraph(graph([spec]), undefined, [{ code: "FETCH_FAILED", severity: "error", subject: "README", detail: "x" }], NOW);
  assert.match(broken[0]!, /FETCH_FAILED/);
});

test("impact reaches indirect dependents, but not through a container", () => {
  const g = graph(
    [spec, node("lib", "core_lib"), node("sdk", "library"), node("app", "app"), node("ops", "app"), node("old", "app", "2024-01-01T00:00:00Z")],
    [uses("sdk", "lib"), uses("app", "sdk"), uses("ops", "sdk", "service"), uses("old", "lib")],
  );
  const lib = buildImpact(g).libraries.find((l) => l.id === "lib")!;
  assert.deepEqual(lib.dependents.map((d) => [d.id, d.active]), [["sdk", true], ["old", false]]);
  assert.deepEqual(lib.indirect.map((d) => [d.id, d.via]), [["app", ["sdk"]]]);
});

test("cached responses expire, and a failed refetch is recorded as stale", async () => {
  let body = "one";
  let status = 200;
  const server = createServer((_, res) => void res.writeHead(status).end(body)).listen(0);
  await new Promise((r) => server.once("listening", r));
  const address = server.address();
  const url = `http://127.0.0.1:${typeof address === "object" ? address!.port : 0}/${process.pid}`;
  const day = 24 * 3_600_000;
  const age = async (): Promise<void> => {
    const old = new Date(Date.now() - 3 * day);
    for (const f of await readdir(CACHE_DIR)) {
      const file = join(CACHE_DIR, f);
      if (f.endsWith(".txt") && (await readFile(file, "utf8")) === body) await utimes(file, old, old);
    }
  };
  try {
    assert.equal((await fetchResult(url)).text, "one");
    body = "two";
    assert.equal((await fetchResult(url)).text, "one", "served from cache while fresh");
    body = "one";
    await age();
    body = "two";
    assert.equal((await fetchResult(url)).text, "two", "refetched once expired");
    await age();
    status = 500;
    assert.equal((await fetchResult(url, { silent: true })).text, "two", "expired copy used in an outage");
    assert.ok(fetchStats.stale.some((s) => s.url === url && s.ageHours >= 71));
    const required = measureFreshness([], 1, new DataQualityLog()).max_stale_hours;
    assert.ok(required >= 71, "a required source counts against publishing");
    fetchStats.stale.length = 0;
    await fetchResult(url, { silent: true, optional: true });
    const dq = new DataQualityLog();
    const freshness = measureFreshness([], 1, dq);
    assert.equal(freshness.max_stale_hours, 0, "an optional one does not");
    assert.equal(freshness.stale_requests, 1, "but it is still reported");
    assert.match(dq.all[0]!.detail, /HTTP 500/);
    status = 404;
    assert.equal((await fetchResult(url)).status, "missing");
  } finally {
    server.close();
  }
});

test("missing legacy IDs in another group cannot mask losses or reject retyping", () => {
  const wallets = Array.from({ length: 10 }, (_, i) => node("old/" + i, "wallet"));
  const before = { nodes: [...wallets, { type: "tool" }], edges: [] };
  const apps = wallets.map((n) => ({ ...n, type: "app" as const }));
  assert.deepEqual(checkGraph(graph([spec, ...apps]), before, [], NOW), []);
  const replacement = wallets.map((n, i) => i < 3 ? node("new/" + i, "wallet") : n);
  assert.match(checkGraph(graph([spec, ...replacement]), before, [], NOW)[0]!, /3 of 10 wallet/);
});
