import assert from "node:assert/strict";
import { test } from "node:test";
import { DataQualityLog } from "../src/data-quality.js";
import { resolveNutSupport } from "../src/ingest/nut-support.js";
import { Node } from "../src/schema.js";

const node = (id: string): Node => Node.parse({ id, type: "wallet", name: id, repos: [id], status: "active" });
const nuts = new Set(["NUT-00", "NUT-07"]);
const yaml = 'repo: x\nroles:\n  wallet: { nuts: ["00", 7, "99"] }\n';

test("any repo that ships the file is read, and only those are fetched", async (t) => {
  const fetched: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    fetched.push(url);
    return new Response(yaml);
  });
  const dq = new DataQualityLog();
  const host = { hasFile: (repo: string, path: string) => repo === "someone/wallet" && path === "nut-support.yaml" };
  const edges = await resolveNutSupport(
    [node("someone/wallet"), node("cashubtc/no-file"), node("other/no-file")],
    nuts, dq, true, host,
  );
  assert.deepEqual(fetched, ["https://raw.githubusercontent.com/someone/wallet/HEAD/nut-support.yaml"]);
  assert.deepEqual(edges.map((e) => `${e.from} ${e.to} ${e.scope} ${e.sources[0]!.kind}`), [
    "someone/wallet NUT-00 wallet repo-declared",
    "someone/wallet NUT-07 wallet repo-declared",
  ]);
  const codes = dq.all.map((i) => i.code);
  assert.ok(codes.includes("NUT_SUPPORT_UNKNOWN_NUT"));
  assert.match(dq.all.find((i) => i.code === "NUT_SUPPORT_DECLARED")!.detail, /^1 repo\(s\).*someone\/wallet/);
});

test("without a file listing, only cashubtc repos are tried", async (t) => {
  const fetched: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    fetched.push(url);
    return new Response(null, { status: 404 });
  });
  const dq = new DataQualityLog();
  await resolveNutSupport([node("cashubtc/cdk"), node("someone/wallet")], nuts, dq, true, { hasFile: () => undefined });
  assert.deepEqual(fetched, ["https://raw.githubusercontent.com/cashubtc/cdk/HEAD/nut-support.yaml"]);
  assert.match(dq.all.find((i) => i.code === "NUT_SUPPORT_DECLARED")!.detail, /^No repo/);
});
