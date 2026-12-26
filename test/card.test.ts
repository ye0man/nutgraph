import assert from "node:assert/strict";
import { test } from "node:test";

test("social card counts only mints that answered, once per mint", async () => {
  const modulePath = "../site/common.js";
  const { liveMintCount } = await import(modulePath);
  const probe = { kind: "mint-probe" };
  const listing = { kind: "mint-directory" };
  assert.equal(liveMintCount([
    { type: "mint_instance", sources: [listing, probe, probe] },
    { type: "mint_instance", sources: [listing] },
    { type: "mint_instance" },
    { type: "app", sources: [probe] },
  ]), 1);
});
