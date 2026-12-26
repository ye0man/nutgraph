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

test("focus is available to filters even without popularity or activity metrics", () => {
  const app = wallet("x/social", { type: "app", repos: [], description: "Chat with Cashu support." });
  const other = wallet("x/other", { repos: [] });
  computeScores([app, other]);
  assert.equal(app.scores.focus, 0.85);
  assert.equal(other.scores.focus, 0.7);
  assert.equal(app.scores.rank, undefined);
});

test("an integration's general popularity cannot crowd Cashu apps out of the top ten", () => {
  const apps = Array.from({ length: 20 }, (_, i) => wallet(`x/cashu-app-${i}`, {
    type: "app", metrics: { stars: 10 + i },
  }));
  const integrations = [
    wallet("x/chat", { type: "app", description: "Chat with Cashu support", metrics: { stars: 9000 } }),
    wallet("x/social", { type: "app", topics: ["nostr", "cashu"], metrics: { stars: 10000 } }),
  ];
  const all = [...apps, ...integrations];
  computeScores(all);
  assert.ok(integrations.every((n) => n.scores.focus === 0.85));
  const top = all.sort((a, b) => b.scores.rank! - a.scores.rank!).slice(0, 10);
  assert.ok(top.every((n) => apps.includes(n)));
  assert.equal(cashuFocus(wallet("x/proxy", { type: "app", tags: ["ai-payments"], topics: ["cashu"] })), 1);
});

test("a README entry reads as a description once its subject link is gone", () => {
  assert.equal(describeEntry("is a mobile Cashu wallet."), "A mobile Cashu wallet.");
  assert.equal(describeEntry(" - are **Rust** bindings for [cdk](x)."), "Rust bindings for cdk.");
  assert.equal(describeEntry("provides confidential inference."), "Provides confidential inference.");
  assert.equal(describeEntry(""), "");
});
