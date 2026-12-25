import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("live mint software takes precedence over directory hints", async (t) => {
  // The resolver writes known-mints.json and caches responses relative to its import-time cwd.
  const cwd = process.cwd();
  const root = await mkdtemp(join(tmpdir(), "nutgraph-mints-"));
  const previous = process.env.NUTGRAPH_MINT_SOURCES;
  t.after(async () => {
    process.chdir(cwd);
    if (previous === undefined) delete process.env.NUTGRAPH_MINT_SOURCES;
    else process.env.NUTGRAPH_MINT_SOURCES = previous;
    await rm(root, { recursive: true, force: true });
  });
  process.chdir(root);
  process.env.NUTGRAPH_MINT_SOURCES = "directory_json";
  const { resolveMints } = await import("../src/ingest/mints/resolve.js");
  const { DataQualityLog } = await import("../src/data-quality.js");
  const directory = "https://directory.example/mints";
  await mkdir("discovery");
  await writeFile("discovery/mints-seed.yaml", "{}");
  await writeFile("discovery/sources.yaml", JSON.stringify({
    directories: [{ id: "mintradar", url: "https://directory.example", json_url: directory }],
  }));
  const live = "https://live.example";
  const fallback = "https://fallback.example";
  const unknown = "https://unknown.example";
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === directory) return Response.json([
      { url: live, version: "Nutmix/0.1" },
      { url: fallback, version: "Nutmix/0.2" },
      { url: unknown, version: "Nutmix/0.3" },
    ]);
    if (url === live + "/v1/info") return Response.json({ pubkey: "ab", version: "cdk-mintd/0.15.0" });
    if (url === fallback + "/v1/info") return Response.json({ pubkey: "cd", nuts: { 1: {} } });
    if (url === unknown + "/v1/info") return Response.json({ pubkey: "ef", version: "NewMint/1.0" });
    return new Response(null, { status: 404 });
  });
  const { edges } = await resolveMints(new Set(["NUT-01"]), new DataQualityLog(), true);
  const runs = (id: string) => edges.find((e) => e.from === id && e.type === "runs");
  assert.equal(runs("mint:ab")?.to, "cashubtc/cdk-mintd");
  assert.equal(runs("mint:ab")?.sources[0]?.ref, "version cdk-mintd/0.15.0");
  assert.equal(runs("mint:ab")?.sources[0]?.kind, "mint-probe");
  assert.equal(runs("mint:cd")?.to, "lescuer97/nutmix");
  assert.equal(runs("mint:cd")?.sources[0]?.url, directory);
  assert.equal(runs("mint:ef"), undefined);
  assert.equal(edges.find((e) => e.type === "implements")?.sources[0]?.kind, "mint-probe");
});
