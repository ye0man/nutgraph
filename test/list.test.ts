import assert from "node:assert/strict";
import { test } from "node:test";
import { graphPage } from "./graph-page.js";

test("project list navigation and version ordering", async (t) => {
  const mint = (name: string, software_version?: string) => ({
    id: name, name, type: "mint_instance", primary_parent: "old/lib", software_version,
  });
  const page = await graphPage(t, "list.html?kind=mint_instance", {
    nodes: [
      { id: "old/lib", name: "Hidden library", type: "library", status: "archived" },
      { id: "Current", name: "Current", type: "wallet", primary_parent: "old/lib" },
      { id: "Behind", name: "Behind", type: "wallet", primary_parent: "old/lib" },
      mint("Latest", "0.10.0"), mint("Older", "0.9.0"), mint("Unknown"), mint("Preview", "0.10.0-rc.1"),
    ],
    edges: [
      { type: "depends_on", role: "primary", from: "Current", to: "old/lib", lag: "up_to_date" },
      { type: "depends_on", role: "primary", from: "Behind", to: "old/lib", lag: "behind_major" },
    ],
  });
  await t.test("a hidden parent opens its map details", () => {
    assert.ok(page("rows").innerHTML.includes('href="./?node=old%2Flib"'));
  });
  await t.test("mint versions sort semantically in both directions, missing last", () => {
    const sort = () => {
      page("head").listeners.get("click")!({ target: { closest: () => ({ dataset: { sort: "lag" } }) } });
      return [...page("rows").innerHTML.matchAll(/<tr>\s*<td><a [^>]*>([^<]+)<\/a>/g)].map((m) => m[1]);
    };
    assert.deepEqual(sort(), ["Older", "Preview", "Latest", "Unknown"]);
    assert.deepEqual(sort(), ["Latest", "Preview", "Older", "Unknown"]);
    page("kind").listeners.get("input")!({ target: { value: "" } });
    assert.deepEqual(sort(), ["Behind", "Current", "Older", "Preview", "Latest", "Unknown"]);
    assert.deepEqual(sort(), ["Current", "Behind", "Latest", "Preview", "Older", "Unknown"]);
  });
});
