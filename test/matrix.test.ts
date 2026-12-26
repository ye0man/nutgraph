import assert from "node:assert/strict";
import { test } from "node:test";
import { graphPage } from "./graph-page.js";

test("live mint matrix", async (t) => {
  const mint = (id: string) => ({ id, name: id, type: "mint_instance" });
  const claim = (from: string, source: object) => ({
    from, to: "NUT-07", type: "implements", sources: [source],
  });
  const page = await graphPage(t, "matrix.html?view=mints", {
    nodes: [{ id: "NUT-07", name: "State", type: "nut" }, mint("Old"), mint("Current"), mint("Offline")],
    edges: [
      claim("Old", { kind: "mint-probe", ref: "https://old.example/v1/info" }),
      claim("Current", { kind: "mint-probe", url: "https://new.example/v1/info" }),
      claim("Offline", { kind: "mint-directory", ref: "https://offline.example" }),
    ],
  });
  const grid = page("grid").innerHTML;
  await t.test("both legacy and current probe evidence are linked", () => {
    assert.ok(grid.includes('href="https://old.example/v1/info"'));
    assert.ok(grid.includes('href="https://new.example/v1/info"'));
  });
  await t.test("directory-only claims are excluded from live rows and totals", () => {
    assert.doesNotMatch(grid, /Offline/);
    assert.match(page("summary").textContent, /^2 live mints/);
    assert.match(grid, /<tfoot>.*<td>2<\/td>/);
  });
});
