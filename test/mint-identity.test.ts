import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("mint identity and retention across live probes and directory fallbacks", async (t) => {
  const cwd = process.cwd();
  const root = await mkdtemp(join(tmpdir(), "nutgraph-identity-"));
  const env = process.env;
  t.after(async () => {
    process.chdir(cwd);
    process.env = env;
    await rm(root, { recursive: true, force: true });
  });
  process.chdir(root);
  process.env = { ...env, NUTGRAPH_MINT_SOURCES: "directory_json", NUTGRAPH_MINT_LIMIT: "5", NUTGRAPH_TOR_SOCKS: "" };
  const { resolveMints } = await import("../src/ingest/mints/resolve.js");
  const { DataQualityLog } = await import("../src/data-quality.js");
  const primary = "https://primary.example/list";
  const secondary = "https://secondary.example/list";
  const live = "https://live.example";
  const alias = "https://alias.example";
  const offline = "https://offline.example";
  const key = "02" + "ab".repeat(32);
  const otherKey = "03" + "cd".repeat(32);
  await mkdir("discovery");
  await writeFile("discovery/mints-seed.yaml", "{}");
  await writeFile("discovery/sources.yaml", JSON.stringify({
    mint_directory: { json_url: primary },
    directories: [{ id: "secondary", url: secondary, json_url: secondary }],
  }));
  const skipped = ["http://hidden.onion", "https://over-limit.example"];
  const last = "2020-01-01T00:00:00Z";
  await mkdir("data");
  await writeFile("data/known-mints.json", JSON.stringify({
    urls: skipped, last_answered: Object.fromEntries(skipped.map((u) => [u, last])),
  }));
  const requests = new Set<string>();
  t.mock.method(globalThis, "fetch", async (url: string) => {
    requests.add(url);
    if (url === primary) return Response.json([
      { url: live }, { url: alias, implementation: "Nutmix", nuts: [1] },
      { url: offline, pubkey: otherKey.toUpperCase(), units: [" USD ", "sat", "SAT", null] },
      { url: "https://duplicate.example", pubkey: otherKey },
    ]);
    if (url === secondary) return Response.json([{ url: alias, pubkey: key }]);
    if (url === live + "/v1/info") return Response.json({
      pubkey: key, network: " Signet ", version: "cdk-mintd/1.0", nuts: { 4: { methods: [{ unit: "sat" }] } },
    });
    return new Response(null, { status: 404 });
  });
  const { nodes, edges } = await resolveMints(new Set(["NUT-01"]), new DataQualityLog(), true);
  await t.test("an offline alias cannot replace a live node or add conflicting edges", () => {
    assert.deepEqual(nodes.filter((n) => n.id === "mint:" + key).map((n) => n.url), [live]);
    assert.deepEqual(edges.filter((e) => e.from === "mint:" + key).map((e) => e.to), ["cashubtc/cdk-mintd"]);
  });
  await t.test("explicit network wins over mainnet inference", () => {
    const mint = nodes.find((n) => n.url === live)!;
    assert.equal(mint.network, "signet");
    assert.ok(!mint.sources.some((s) => s.kind === "inferred"));
  });
  await t.test("primary directory provides stable identity and units even without a probe", () => {
    const mint = nodes.find((n) => n.url === offline)!;
    assert.equal(mint.id, "mint:" + otherKey);
    assert.deepEqual(mint.units, ["sat", "usd"]);
    assert.equal(nodes.filter((n) => n.id === mint.id).length, 1);
  });
  await t.test("unattempted URLs retain their last answer timestamps", async () => {
    const known = JSON.parse(await readFile("data/known-mints.json", "utf8"));
    for (const url of skipped) {
      assert.ok(!requests.has(url + "/v1/info"));
      assert.ok(known.urls.includes(url));
      assert.equal(known.last_answered[url], last);
    }
  });
});
