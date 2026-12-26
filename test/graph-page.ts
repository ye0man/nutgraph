import type { TestContext } from "node:test";

class ElementStub {
  innerHTML = "";
  textContent = "";
  classList = { toggle() {}, add() {} };
  listeners = new Map<string, (event: unknown) => void>();
  addEventListener(type: string, handler: (event: unknown) => void) {
    this.listeners.set(type, handler);
  }
  remove() {}
  closest(selector: string) { return selector === "label" ? this : null; }
  querySelector() { return null; }
}

/** Run a graph page's real fetch, indexing and rendering code with a small DOM fixture. */
export async function graphPage(t: TestContext, path: string, graph: unknown) {
  const elements: Record<string, ElementStub> = {};
  const get = (id: string) => elements[id] ??= new ElementStub();
  const globals = {
    document: { getElementById: get, querySelectorAll: () => [] },
    location: new URL(path, "https://example.org/"),
    history: { replaceState() {} },
  };
  Object.assign(globalThis, globals);
  t.after(() => {
    for (const key of Object.keys(globals)) Reflect.deleteProperty(globalThis, key);
  });
  t.mock.method(globalThis, "fetch", async () => Response.json(graph));
  await import("../site/" + path.split(".")[0] + ".js");
  await new Promise((resolve) => setImmediate(resolve));
  if (get("boot").textContent) throw new Error(get("boot").textContent);
  return get;
}
