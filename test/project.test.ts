import assert from "node:assert/strict";
import { test } from "node:test";
import { graphPage } from "./graph-page.js";

test("unknown dependencies do not earn an all-clear on the status page", async (t) => {
  const page = await graphPage(t, "project.html?id=a/app", {
    nodes: ["a/app", "b/lib"].map((id) => ({ id, name: id, type: "app" })),
    edges: [
      { type: "depends_on", from: "a/app", to: "b/lib", lag: "unknown" },
      { type: "depends_on", from: "a/app", to: "b/lib", lag: "behind_patch", resolved_version: "0.18.2", latest_at_build: "0.18.8" },
    ],
  });
  assert.match(page("project").innerHTML, /unknown for 1 of 2/);
  assert.match(page("project").innerHTML, /a patch release behind/);
  assert.doesNotMatch(page("project").innerHTML, /Nothing it depends on/);
});
