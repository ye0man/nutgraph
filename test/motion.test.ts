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
    attr(key: string, value: string) { attrs[key] = value; return this; },
  };
  let arrived = false;
  placeBranch(path, "visible", () => {
    assert.equal(attrs.d, "visible");
    arrived = true;
  });
  assert.ok(arrived);
});

test("a late frame slows the move down instead of skipping ahead, up to a limit", async () => {
  const { play } = await import(motion);
  const run = (gaps: number[]) => {
    let frame: ((now: number) => void) | undefined;
    let done = 0;
    const seen: number[] = [];
    const stop = play(850, (t: number) => seen.push(t), () => done++, (f: (now: number) => void) => (frame = f));
    let now = 1000;
    for (const gap of [0, ...gaps]) {
      const f = frame;
      frame = undefined;
      f?.(now += gap);
    }
    return { seen, stop, done: () => done, tick: () => frame?.(now + 16) };
  };
  const hitch = run([17, 200, 17]).seen;
  assert.equal(hitch[0], 0, "starts from where things are, however long it took to get going");
  assert.ok(Math.abs(hitch[2]! - hitch[1]! - 34 / 850) < 1e-9, "a 200 ms stall advances by one step");
  const slow = run(Array(20).fill(200));
  assert.equal(slow.seen.at(-1), 1);
  assert.ok(slow.seen.length <= 9, "a slow machine still finishes in little more than the usual time");
  assert.equal(slow.done(), 1);
  const stopped = run([17]);
  stopped.stop();
  stopped.tick();
  assert.equal(stopped.seen.length, 2);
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
