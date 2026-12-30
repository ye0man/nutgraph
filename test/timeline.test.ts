import assert from "node:assert/strict";
import { test } from "node:test";

const modulePath = "../site/timeline.js";

test("historical counts include hubs and filter unborn, hidden and mint nodes", async () => {
  const { projectCount } = await import(modulePath);
  const nodes = [
    { type: "core_lib", _leaf: false, created_at: "2023-01-01" },
    { type: "app", _leaf: true, metrics: { created_at: "2024-05-01" } },
    { type: "wallet", _leaf: true }, { type: "mint_instance" }, { type: "spec" },
  ];
  assert.equal(projectCount(nodes, null, () => false), 3);
  assert.equal(projectCount(nodes, "2024-01", (n: { type: string }) => n.type === "wallet"), 1);
});

test("both displayed link endpoints must exist at the chosen month", async () => {
  const { linkAlive } = await import(modulePath);
  const early = { type: "library", created_at: "2023-01-01" };
  const late = { type: "app", created_at: "2024-01-01" };
  assert.equal(linkAlive(early, late, "2023-10"), false);
  assert.equal(linkAlive(late, early, "2023-10"), false);
  assert.equal(linkAlive(late, early, "2024-01"), true);
  assert.equal(linkAlive(early, { type: "mint_instance" }, "2024-01"), false);
});

test("pausing records the displayed month and history restores it without restarting playback", async (t) => {
  const { wireTime } = await import(modulePath);
  const handlers = new Map<string, () => void>();
  const location = new URL("https://example.org/?until=2023-01");
  const listen = (key: string, cb: () => void) => handlers.set(key, cb);
  const element = { value: "", textContent: "", setAttribute() {}, addEventListener: listen };
  const play = { ...element };
  const globals = { location, addEventListener: listen, matchMedia: () => ({ matches: false }) };
  Object.assign(globalThis, globals);
  t.after(() => { for (const key of Object.keys(globals)) Reflect.deleteProperty(globalThis, key); });
  t.mock.timers.enable({ apis: ["setInterval"] });
  let month: string | null = null;
  const saved: (string | null)[] = [];
  wireTime((id: string) => id === "play" ? play : element, (value: string | null, record: boolean) => {
    month = value;
    if (record) saved.push(value);
  });
  assert.equal(month, "2023-01");
  handlers.get("click")!();
  t.mock.timers.tick(140);
  handlers.get("click")!();
  assert.deepEqual(saved, ["2023-02"]);
  handlers.get("click")!();
  location.search = "?until=2022-09";
  handlers.get("popstate")!();
  t.mock.timers.tick(280);
  assert.equal(month, "2022-09");
  assert.equal(element.value, "0");
  assert.equal(play.textContent, "Play");
  location.search = "";
  handlers.get("popstate")!();
  assert.equal(month, null);
  assert.deepEqual(saved, ["2023-02"]);
});
