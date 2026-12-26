import assert from "node:assert/strict";
import { test } from "node:test";

const motion = "../site/motion.js";

test("an interrupted branch resumes at the same frame as its node and clears stale geometry", async () => {
  const { branchTween, takeFrame } = await import(motion);
  const start = { from: 0, start: 20, angle: 0, end: 95 };
  const target = { from: 1, start: 60, angle: 2, end: 295 };
  const n = { _parent: "hub", _angle: 2, _radius: 300, _now: { angle: 0.5, radius: 150 } };
  const partial = branchTween(n, start, target)(0.25);
  const frame = takeFrame(n, () => target);
  assert.equal(frame.line.angle, frame.angle);
  assert.equal(frame.line.end, frame.radius - 5);
  const reverse = branchTween(n, frame.line, start);
  assert.deepEqual(reverse(0), partial);
  reverse(1);
  assert.deepEqual(takeFrame(n, () => start), { angle: 2, radius: 300, line: { ...start, parent: "hub" } });
});

test("a branch restored under Marks has its new geometry before the fade begins", async () => {
  const { placeBranch } = await import(motion);
  const attrs: Record<string, string> = { d: "hidden" };
  const path = {
    interrupt() { return this; },
    attr(key: string, value: string) { attrs[key] = value; return this; },
  };
  let arrived = false;
  placeBranch(path, "visible", () => {
    assert.equal(attrs.d, "visible");
    arrived = true;
  });
  assert.ok(arrived);
});

test("rotation initializes and toggles when browser storage is unavailable", async () => {
  const { turningPreference } = await import(motion);
  const denied = { get localStorage() { throw new Error("blocked"); } };
  assert.equal(turningPreference(undefined, denied), true);
  assert.equal(turningPreference(false, denied), false);
  const readOnly = { localStorage: { getItem: () => "off", setItem() { throw new Error("quota"); } } };
  assert.equal(turningPreference(undefined, readOnly), false);
  assert.equal(turningPreference(true, readOnly), true);
});
