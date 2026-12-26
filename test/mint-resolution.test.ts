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
  const silent = "https://silent.example";
  const quiet = "https://quiet.example";
  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
  await mkdir("data");
  await writeFile("data/known-mints.json", JSON.stringify({
    urls: [silent, quiet],
    last_answered: { [silent]: daysAgo(40), [quiet]: daysAgo(5) },
  }));
  const live = "https://live.example";
  const fallback = "https://fallback.example";
  const unknown = "https://unknown.example";
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === directory) return Response.json([
      { url: live, version: "Nutmix/0.1" },
      { url: fallback, version: "Nutmix/0.2", uptimePct30d: 98.5, units: ["usd"] },
      { url: unknown, version: "Nutmix/0.3" },
    ]);
    if (url === live + "/v1/info") return Response.json({ pubkey: "ab", version: "cdk-mintd/0.15.0" });
    if (url === fallback + "/v1/info") return Response.json({
      pubkey: "cd",
      nuts: { 1: {}, 4: { methods: [{ method: "bolt11", unit: "sat" }] }, 5: { methods: [{ method: "bolt11", unit: "SAT" }] } },
    });
    if (url === unknown + "/v1/info") return Response.json({ pubkey: "ef", version: "NewMint/1.0" });
    return new Response(null, { status: 404 });
  });
  const { readFile } = await import("node:fs/promises");
  const original = await readFile("data/known-mints.json", "utf8");
  const limit = process.env.NUTGRAPH_MINT_LIMIT;
  try {
    process.env.NUTGRAPH_MINT_LIMIT = "0";
    await resolveMints(new Set(), new DataQualityLog(), true, [], { persistMints: false });
    assert.equal(await readFile("data/known-mints.json", "utf8"), original);
  } finally {
    if (limit === undefined) delete process.env.NUTGRAPH_MINT_LIMIT;
    else process.env.NUTGRAPH_MINT_LIMIT = limit;
  }
  const dq = new DataQualityLog();
  const { edges, nodes } = await resolveMints(new Set(["NUT-01"]), dq, true);
  const mint = (id: string) => nodes.find((n) => n.id === id)!;

  // What the mint reports is data, not a note on an edge.
  assert.equal(mint("mint:ab").software, "cdk-mintd");
  assert.equal(mint("mint:ab").software_version, "0.15.0");
  // It said nothing about itself, so the directory's word stands, with its uptime.
  assert.equal(mint("mint:cd").software, "Nutmix");
  assert.equal(mint("mint:cd").software_version, "0.2");
  assert.equal(mint("mint:cd").metrics.uptime, 0.985);
  // Units come from the mint's own methods before a directory's list.
  assert.deepEqual(mint("mint:cd").units, ["sat"]);
  // Answers, deals in sats, no test marker: mainnet, and marked as a guess.
  assert.equal(mint("mint:cd").network, "mainnet");
  assert.ok(mint("mint:cd").sources.some((s) => s.kind === "inferred"));
  // Nothing to go on: no network is better than a wrong one.
  assert.equal(mint("mint:ab").network, undefined);

  // A known mint silent for over a month is no longer probed; a quieter one is kept.
  const known = JSON.parse(await readFile("data/known-mints.json", "utf8"));
  assert.ok(!known.urls.includes(silent));
  assert.ok(known.urls.includes(quiet) && known.urls.includes(live));
  assert.ok(dq.all.some((i) => i.code === "KNOWN_MINT_FORGOTTEN"));

  const runs = (id: string) => edges.find((e) => e.from === id && e.type === "runs");
  assert.equal(runs("mint:ab")?.to, "cashubtc/cdk-mintd");
  assert.equal(runs("mint:ab")?.sources[0]?.ref, "version cdk-mintd/0.15.0");
  assert.equal(runs("mint:ab")?.sources[0]?.kind, "mint-probe");
  assert.equal(runs("mint:cd")?.to, "lescuer97/nutmix");
  assert.equal(runs("mint:cd")?.sources[0]?.url, directory);
  assert.equal(runs("mint:ef"), undefined);
  assert.equal(edges.find((e) => e.type === "implements")?.sources[0]?.kind, "mint-probe");
  assert.equal(edges.find((e) => e.type === "implements")?.sources[0]?.url, fallback + "/v1/info");
});
