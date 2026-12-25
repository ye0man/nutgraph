import assert from "node:assert/strict";
import { test } from "node:test";
import { DataQualityLog } from "../src/data-quality.js";
import { discoverDirectories, parseDirectoryJson } from "../src/ingest/mints/directories.js";

const source = { id: "mintradar", url: "https://example.test/api/mints/known" };

test("a directory's JSON yields mints with identity and software hints", () => {
  const mints = parseDirectoryJson(
    [
      { url: "https://21mint.me", name: "21Mint", pubkey: "03AB", version: "Nutshell/0.21.0", online: true, uptimePct30d: 99.97, units: ["usd", "SAT"] },
      { url: "https://down.example", online: false },
      { url: "https://gone.example", archived: true },
      { url: "not a url" },
      { name: "no url" },
      null,
    ],
    source,
  );
  assert.deepEqual(mints, [
    { url: "https://21mint.me", name: "21Mint", pubkey: "03ab", implementation: "Nutshell", version: "0.21.0", uptime: 0.9997, units: ["sat", "usd"], source },
    // Offline is the probe's call; archived is the directory saying it is gone.
    { url: "https://down.example", name: undefined, pubkey: undefined, implementation: undefined, version: undefined, source },
  ]);
});

test("a list wrapped in an object is found; anything else is not a mint list", () => {
  assert.equal(parseDirectoryJson({ mints: [{ url: "https://a.example" }] }, source)?.length, 1);
  assert.equal(parseDirectoryJson({ error: "nope" }, source), undefined);
  assert.equal(parseDirectoryJson(undefined, source), undefined);
  assert.deepEqual(parseDirectoryJson([], source), []);
});

test("a version with no implementation prefix stays a version", () => {
  const [m] = parseDirectoryJson([{ url: "https://a.example", version: "0.18.1" }], source)!;
  assert.equal(m!.implementation, undefined);
  assert.equal(m!.version, "0.18.1");
});

test("a directory with a json_url is never scraped", async () => {
  const dq = new DataQualityLog();
  // The page URL is unroutable: a scrape attempt would be reported as unreachable.
  const hosts = await discoverDirectories(
    [{ id: "x", url: "http://127.0.0.1:1/", json_url: "http://127.0.0.1:1/api" }],
    dq,
    false,
  );
  assert.deepEqual(hosts, []);
  assert.equal(dq.count, 0);
});
