import assert from "node:assert/strict";
import { test } from "node:test";
import { badgePath, buildBadges, renderBadge, standing } from "../src/build/badges.js";
import { Graph, SCHEMA_VERSION } from "../src/schema.js";

const pkg = (lag: string, range: string, latest: string) => ({ lag, range, latest, registry: "npm" }) as Parameters<typeof standing>[0];

test("a badge says how far behind in the impact page's words", () => {
  assert.deepEqual(standing(pkg("up_to_date", "^4.11.0", "4.15.0")), { message: "current line", tone: "good" });
  assert.deepEqual(standing({ ...pkg("up_to_date", "^4.15.0", "4.15.0"), resolved: "4.15.0" }), { message: "current", tone: "good" });
  assert.equal(standing({ ...pkg("up_to_date", "=0.18.2", "0.18.8"), accepts_latest: false }).message, "excludes latest");
  assert.equal(standing(pkg("behind_patch", "=0.18.2", "0.18.8")).message, "patch behind");
  assert.equal(standing({ ...pkg("up_to_date", "^1", "1.0.0"), superseded_by: "new" }).message, "package replaced");
  assert.deepEqual(standing(pkg("behind_minor", "~4.10.0", "4.15.0")), { message: "minor behind", tone: "plain" });
  assert.deepEqual(standing(pkg("behind_major", "^3.6.1", "4.15.0")), { message: "1 major behind", tone: "bad" });
  assert.deepEqual(standing(pkg("behind_major", "^2.1", "4.15.0")), { message: "2 majors behind", tone: "bad" });
  // While a library is 0.x, each minor is a breaking release.
  assert.deepEqual(standing(pkg("behind_major", "0.15.1", "0.18.8")), { message: "3 minors behind", tone: "bad" });
  assert.deepEqual(standing(pkg("behind_major", "git:main", "4.15.0")), { message: "breaking release behind", tone: "bad" });
  assert.deepEqual(standing(pkg("ahead", "5.0.0-rc.4", "4.15.0")), { message: "ahead", tone: "good" });
  assert.deepEqual(standing(pkg("unknown", "git:main", "4.15.0")), { message: "version unknown", tone: "plain" });
});

test("every project gets a badge for what it is built on, at a path made from its id", () => {
  const node = (id: string, type: string, name = id) => ({ id, type, name, status: "active" });
  const dep = (from: string, to: string, role: string, range: string, lag: string) => ({
    from, to, type: "depends_on", role, lag,
    packages: [{ registry: "npm", name: to, range, scope: "runtime", manifest: "package.json", latest: "4.15.0", lag }],
  });
  const graph = Graph.parse({
    schema_version: SCHEMA_VERSION,
    generated_at: "2026-01-01T00:00:00Z",
    freshness: { stale_requests: 0, max_stale_hours: 0, metadata_coverage: 1 },
    counts: { nodes: 0, edges: 0, by_type: {} },
    nodes: [node("o/cashu-ts", "core_lib", "cashu-ts"), node("o/sdk", "library", "SDK"), node("me/my wallet", "wallet")],
    edges: [dep("me/my wallet", "o/sdk", "primary", "^4.15.0", "up_to_date"), dep("me/my wallet", "o/cashu-ts", "secondary", "^3.0.0", "behind_major")],
  });
  assert.deepEqual(buildBadges(graph), [
    { file: "me/my-wallet/o/sdk.svg", label: "SDK", message: "current line", tone: "good" },
    { file: "me/my-wallet.svg", label: "SDK", message: "current line", tone: "good" },
    { file: "me/my-wallet/o/cashu-ts.svg", label: "cashu-ts", message: "1 major behind", tone: "bad" },
  ]);
  graph.nodes.push({ ...graph.nodes[0]!, id: "other/sdk" });
  graph.edges.push({ ...graph.edges[0]!, role: "secondary", to: "other/sdk" });
  const files = buildBadges(graph).map((b) => b.file);
  assert.equal(new Set(files).size, 4);
  assert.ok(files.includes("me/my-wallet/other/sdk.svg"));
  assert.equal(badgePath("../Etc/passwd"), "-/etc/passwd");
});

test("a badge is a small self-contained SVG with its text escaped", () => {
  const svg = renderBadge({ label: "a<b", message: "current", tone: "good" });
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="\d+" height="20" role="img" aria-label="a&lt;b: current">/);
  assert.ok(!svg.includes("a<b") && !svg.includes("href") && !svg.includes("<script"));
});
