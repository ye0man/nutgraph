import assert from "node:assert/strict";
import { test } from "node:test";
import { buildImpact } from "../src/build/impact.js";
import { Graph, SCHEMA_VERSION } from "../src/schema.js";

const NOW = "2026-06-01T00:00:00.000Z";
const node = (id: string, type: string, extra: object = {}) => ({
  id, type, name: id, status: "active", metrics: { last_commit: "2026-05-01T00:00:00Z", stars: 1 }, ...extra,
});
const dep = (from: string, to: string, lag: string, scope = "runtime", extra: object = {}) => ({
  from, to, type: "depends_on", lag, declared_range: "^1.0.0",
  packages: [{ registry: "npm", name: `@x/${to}`, range: "^1.0.0", scope, manifest: "package.json", latest: "2.0.0", lag, ...extra }],
  sources: [{ kind: "manifest", ref: "package.json", url: `https://example.test/${from}/package.json` }],
});
const graph = (nodes: object[], edges: object[]) =>
  Graph.parse({
    schema_version: SCHEMA_VERSION,
    generated_at: NOW,
    freshness: { stale_requests: 0, max_stale_hours: 0, metadata_coverage: 1 },
    counts: { nodes: nodes.length, edges: edges.length, by_type: {} },
    nodes,
    edges,
  });

test("direct dependents are listed active first, then most at risk, then most starred", () => {
  const report = buildImpact(
    graph(
      [
        node("lib", "core_lib"),
        node("current", "wallet"),
        node("behind-small", "wallet", { metrics: { last_commit: "2026-05-01T00:00:00Z", stars: 5 } }),
        node("behind-big", "wallet", { metrics: { last_commit: "2026-05-01T00:00:00Z", stars: 500 } }),
        node("stale", "app", { metrics: { last_commit: "2024-01-01T00:00:00Z", stars: 9000 } }),
        node("archived", "app", { status: "archived" }),
      ],
      [
        dep("current", "lib", "up_to_date"),
        dep("behind-small", "lib", "behind_major"),
        dep("behind-big", "lib", "behind_major", "runtime", { resolved: "1.4.2" }),
        dep("stale", "lib", "behind_major"),
        dep("archived", "lib", "behind_major"),
      ],
    ),
  );
  const [lib] = report.libraries;
  assert.deepEqual(lib!.dependents.map((d) => d.id), ["behind-big", "behind-small", "current", "stale", "archived"]);
  assert.deepEqual(lib!.dependents.map((d) => d.active), [true, true, true, false, false]);
  assert.deepEqual(
    { direct: lib!.counts.direct, active: lib!.counts.active, behind_major: lib!.counts.behind_major, up_to_date: lib!.counts.up_to_date },
    { direct: 5, active: 3, behind_major: 4, up_to_date: 1 },
  );
  const big = lib!.dependents[0]!;
  assert.equal(big.resolved, "1.4.2");
  assert.equal(big.manifest_url, "https://example.test/behind-big/package.json");
  assert.deepEqual(lib!.packages, [{ registry: "npm", name: "@x/lib", latest: "2.0.0", dependents: 5, superseded_by: undefined }]);
});

test("a release travels down a chain of runtime dependencies, with the path it takes", () => {
  const report = buildImpact(
    graph(
      [node("lib", "core_lib"), node("sdk", "library"), node("app", "wallet"), node("plugin", "app")],
      [dep("sdk", "lib", "up_to_date"), dep("app", "sdk", "up_to_date"), dep("plugin", "app", "up_to_date")],
    ),
  );
  const lib = report.libraries.find((l) => l.id === "lib")!;
  assert.deepEqual(lib.dependents.map((d) => d.id), ["sdk"]);
  assert.deepEqual(lib.indirect.map((d) => [d.id, d.via]), [["app", ["sdk"]], ["plugin", ["sdk", "app"]]]);
  assert.equal(lib.counts.indirect, 2);
});

test("a test dependency or a container image does not pass a release on", () => {
  const report = buildImpact(
    graph(
      [node("lib", "core_lib"), node("mint", "mint_software"), node("tests-against", "app"), node("runs-image", "app")],
      [dep("mint", "lib", "up_to_date"), dep("tests-against", "mint", "unknown", "dev"), dep("runs-image", "mint", "unknown", "service")],
    ),
  );
  const lib = report.libraries.find((l) => l.id === "lib")!;
  assert.deepEqual(lib.indirect, []);
  // They are still direct dependents of the mint itself, with their scope.
  const mint = report.libraries.find((l) => l.id === "mint")!;
  assert.deepEqual(mint.dependents.map((d) => `${d.id}:${d.scope}`).sort(), ["runs-image:service", "tests-against:dev"]);
});

test("a project that depends on the library directly is not also listed as indirect; forks are separate", () => {
  const report = buildImpact(
    graph(
      [node("lib", "core_lib"), node("sdk", "library"), node("app", "wallet"), node("copy", "library")],
      [
        dep("sdk", "lib", "up_to_date"),
        dep("app", "lib", "behind_minor"),
        dep("app", "sdk", "up_to_date"),
        { from: "copy", to: "lib", type: "fork_of", declared_range: "1.2.0", sources: [{ kind: "host-fork" }] },
      ],
    ),
  );
  const lib = report.libraries.find((l) => l.id === "lib")!;
  assert.deepEqual(lib.dependents.map((d) => d.id).sort(), ["app", "sdk"]);
  assert.deepEqual(lib.indirect, []);
  assert.deepEqual(lib.forks, [{ id: "copy", name: "copy", active: true, version: "1.2.0" }]);
  // Libraries are ordered by how many depend on them.
  assert.deepEqual(report.libraries.map((l) => l.id), ["lib", "sdk"]);
});
