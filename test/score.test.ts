import assert from "node:assert/strict";
import { test } from "node:test";
import { describeEntry } from "../src/ingest/readme.js";
import { Node } from "../src/schema.js";
import { cashuFocus, computeScores } from "../src/score/rank.js";

const wallet = (id: string, extra: Partial<Node> = {}): Node =>
  Node.parse({ id, type: "wallet", name: id.split("/")[1], repos: [id], status: "active", ...extra });

test("a project about Cashu keeps its rank; one with Cashu as a feature is scaled down", () => {
  assert.equal(cashuFocus(wallet("cashubtc/cashu.me")), 1);
  assert.equal(cashuFocus(wallet("minibits-cash/minibits_wallet", { category: "Wallets" })), 1);
  assert.equal(cashuFocus(wallet("zeusln/zeus", { category: "Wallets- On-Chain/Lightning Wallets" })), 0.7);
  assert.equal(cashuFocus(wallet("x/amethyst", { category: "Wallets - Nostr NIP-60/61 support" })), 0.7);
  // Its own description says it does Cashu: between the two.
  assert.equal(cashuFocus(wallet("zeusln/zeus", { description: "A Lightning wallet with Cashu ecash integration." })), 0.85);
  // The owner tagged the repo, or the project carries its own protocol code.
  assert.equal(cashuFocus(wallet("x/pay", { topics: ["bitcoin", "cashu"] })), 1);
  assert.equal(cashuFocus(wallet("x/pay", { topics: ["donuts", "peanuts-app"] })), 0.7);
  assert.equal(cashuFocus(wallet("x/core", { type: "library", linkage: "own_implementation" })), 1);
  assert.equal(cashuFocus(Node.parse({ id: "a/b", type: "core_lib", name: "b" })), 1);
});

test("a smaller Cashu wallet outranks a larger wallet that only supports Cashu", () => {
  const now = new Date().toISOString();
  const filler = Array.from({ length: 10 }, (_, i) =>
    wallet(`x/w${i}`, { category: "Wallets", metrics: { stars: i, last_commit: now } }),
  );
  const native = wallet("x/native", { category: "Wallets", metrics: { stars: 200, last_commit: now } });
  const feature = wallet("x/big", {
    category: "Wallets- On-Chain/Lightning Wallets",
    metrics: { stars: 5000, last_commit: now },
  });
  computeScores([...filler, native, feature]);
  assert.equal(feature.scores.focus, 0.7);
  assert.ok(native.scores.rank! > feature.scores.rank!);
});

test("a README entry reads as a description once its subject link is gone", () => {
  assert.equal(describeEntry("is a mobile Cashu wallet."), "A mobile Cashu wallet.");
  assert.equal(describeEntry(" - are **Rust** bindings for [cdk](x)."), "Rust bindings for cdk.");
  assert.equal(describeEntry("provides confidential inference."), "Provides confidential inference.");
  assert.equal(describeEntry(""), "");
});
