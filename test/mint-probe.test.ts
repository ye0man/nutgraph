import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMintVersion, unitsOf } from "../src/ingest/mints/probe.js";

test("a NUT-06 version splits into implementation and version", () => {
  assert.deepEqual(parseMintVersion("Nutshell/0.22.1"), { software: "Nutshell", version: "0.22.1" });
  assert.deepEqual(parseMintVersion(" cdk-mintd/v0.18.8 "), { software: "cdk-mintd", version: "0.18.8" });
  assert.deepEqual(parseMintVersion("0.22"), { version: "0.22" });
  assert.deepEqual(parseMintVersion("Nutshell"), { software: "Nutshell" });
  assert.deepEqual(parseMintVersion("Nutshell/"), { software: "Nutshell" });
  assert.deepEqual(parseMintVersion(undefined), {});
});

test("units are read from the mint and melt methods, once each", () => {
  const nuts = {
    4: { methods: [{ method: "bolt11", unit: "sat" }, { method: "bolt11", unit: "USD" }], disabled: false },
    5: { methods: [{ method: "bolt11", unit: "sat" }] },
    7: { supported: true },
  };
  assert.deepEqual(unitsOf(nuts), ["sat", "usd"]);
  assert.deepEqual(unitsOf({ 4: { methods: "bolt11" } }), []);
  assert.deepEqual(unitsOf(undefined), []);
});
