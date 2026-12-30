import assert from "node:assert/strict";
import { test } from "node:test";

const modulePath = "../site/filter.js";
const leaf = (type: string, ink: string) => ({ id: `${type}:${ink}`, type, _ink: ink, _leaf: true });

test("a project goes when either its kind or its line is switched off", async () => {
  const { isOff } = await import(modulePath);
  const kids = new Map();
  const app = leaf("app", "behind");
  assert.equal(isOff(app, new Set(), kids), false);
  assert.equal(isOff(app, new Set(["behind"]), kids), true);
  assert.equal(isOff(app, new Set(["app"]), kids), true);
  assert.equal(isOff(app, new Set(["wallet", "current"]), kids), false);
});

test("a hub stays while anything on it does, and core libraries always stay", async () => {
  const { isOff } = await import(modulePath);
  const hub = { id: "hub", type: "library", _ink: "behind", _leaf: false };
  const core = { id: "core", type: "core_lib", _ink: "plain", _leaf: false };
  const outer = { id: "outer", type: "library", _ink: "behind", _leaf: false };
  const kids = new Map<string, unknown[]>([
    ["hub", [leaf("app", "current"), leaf("wallet", "behind")]],
    ["core", [leaf("app", "plain")]],
    ["outer", [hub]],
  ]);
  assert.equal(isOff(hub, new Set(["behind"]), kids), false);
  assert.equal(isOff(outer, new Set(["behind"]), kids), false);
  // Its last visible project went with its kind, so the hub and the one it hangs off go too.
  assert.equal(isOff(hub, new Set(["behind", "app"]), kids), true);
  assert.equal(isOff(outer, new Set(["behind", "app"]), kids), true);
  // Marks alone never remove a hub.
  assert.equal(isOff(hub, new Set(["app", "wallet", "library"]), kids), false);
  assert.equal(isOff(core, new Set(["plain"]), kids), false);
});
