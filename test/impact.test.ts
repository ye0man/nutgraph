import assert from "node:assert/strict";
import { test } from "node:test";

// Exercise the page's input and click handlers without a browser or generated data.
class ElementStub {
  value = "";
  innerHTML = "";
  classList = { toggle() {} };
  listeners = new Map<string, (event: { target: ElementStub }) => void>();
  addEventListener(name: string, listener: (event: { target: ElementStub }) => void) {
    this.listeners.set(name, listener);
  }
  fire(name: string) {
    this.listeners.get(name)!({ target: this });
  }
  setAttribute() {}
  remove() {}
  querySelector() { return null; }
}

test("release impact tracks exact prereleases and clears hidden filters", async (t) => {
  const dep = { type: "wallet", registry: "npm", active: true, package: "cashu-ts" };
  const library = {
    id: "cashu-ts", name: "cashu-ts", counts: { direct: 2 }, packages: [{ latest: "4.15.0" }],
    indirect: [], forks: [],
    dependents: [
      { ...dep, id: "a", name: "Preview", range: "5.0.0-rc.15" },
      { ...dep, id: "b", name: "Stable", range: "^4.0.0" },
    ],
  };
  const version = new ElementStub();
  const rows = new ElementStub();
  const pre = Object.assign(new ElementStub(), { dataset: { outcome: "pre" } });
  const tiles = Object.assign(new ElementStub(), { children: [pre] });
  const elements: Record<string, ElementStub> = { version, rows, tiles };
  const globals = {
    document: { getElementById: (id: string) => elements[id] ??= new ElementStub() },
    location: new URL("https://example.org/impact.html"),
    history: { replaceState() {} },
  };
  Object.assign(globalThis, globals);
  t.after(() => {
    for (const key of Object.keys(globals)) Reflect.deleteProperty(globalThis, key);
  });
  t.mock.method(globalThis, "fetch", async () => Response.json({ libraries: [library] }));
  const page = "../site/impact.js";
  await import(page);
  await new Promise((resolve) => setImmediate(resolve));

  function plan(value: string) {
    version.value = value;
    version.fire("input");
  }

  await t.test("only the matching major, minor and patch count", () => {
    plan("5.0.0");
    assert.match(rows.innerHTML, /On its pre-release/);
    for (const target of ["5.0.1", "5.1.0", "6.0.0"]) {
      plan(target);
      assert.doesNotMatch(rows.innerHTML, /On its pre-release/, target);
    }
  });

  await t.test("changing versions restores all rows when the selected tile disappears", () => {
    plan("5.0.0");
    pre.fire("click");
    assert.match(rows.innerHTML, /Preview/);
    assert.doesNotMatch(rows.innerHTML, /Stable/);
    plan("6.0.0");
    assert.doesNotMatch(tiles.innerHTML, /data-outcome="pre"/);
    assert.match(rows.innerHTML, /Preview/);
    assert.match(rows.innerHTML, /Stable/);
  });
});
