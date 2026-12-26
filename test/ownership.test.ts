import assert from "node:assert/strict";
import { test } from "node:test";
import { maintenanceEdges } from "../src/build/graph.js";
import { DataQualityLog } from "../src/data-quality.js";
import { parseRepoManifests } from "../src/ingest/manifests.js";
import { resolveDependencies } from "../src/resolve/dependencies.js";
import { Node } from "../src/schema.js";

const node = (id: string, host: string, type: Node["type"]) =>
  Node.parse({ id, type, name: id, host, repos: type === "org" ? [] : [id], status: "active" });

test("maintenance requires the same host and owner", () => {
  const edges = maintenanceEdges([node("org:owner", "github", "org"), node("owner/app", "github", "wallet"),
    node("owner/other", "forgejo", "wallet")]);
  assert.deepEqual(edges.map((e) => [e.from, e.to]), [["owner/app", "org:owner"]]);
});

test("private crates do not contribute registry downloads even when curated", async (t) => {
  const library = node("owner/lib", "github", "library");
  const files = parseRepoManifests([
    { path: "Cargo.toml", text: "[workspace.package]\npublish = false" },
    ...["false", "[]", '["private"]', "{ workspace = true }"].map((policy, i) => ({
      path: i + "/Cargo.toml", text: '[package]\nname = "private' + i + '"\npublish = ' + policy,
    })),
  ]);
  assert.equal(files.publishes.filter((p) => p.internal).length, 4);
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ crate: { recent_downloads: 300 } }));
  await resolveDependencies([library], {
    id: "github",
    async fetchContents() { return { status: "ok", value: { ...files, manifests: 5 } }; },
    async fetchRepoMeta() { return { status: "ok", value: {} }; },
    async findSource() { return undefined; },
  }, { lookup: () => undefined, all: () => [{ node: library.id, registry: "crates", name: "private0" }] },
  new DataQualityLog(), true);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(library.metrics.downloads, undefined);
});
