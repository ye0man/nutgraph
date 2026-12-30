/** The short way round from one angle to another. */
export const sweep = (a, b) => a + ((((b - a + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) - Math.PI;
export const mix = (a, b, t) => a + (b - a) * t;

/** Capture the last rendered frame before interrupting the old transitions. */
export function takeFrame(n, destination) {
  const frame = {
    angle: n._now?.angle ?? n._angle,
    radius: n._now?.radius ?? n._radius,
    line: n._parent ? { ...(n._lineNow ?? destination(n)), parent: n._parent } : null,
  };
  n._now = n._lineNow = undefined;
  return frame;
}

export function branchTween(n, old, target) {
  const from = sweep(old.from, target.from);
  const angle = sweep(old.angle, target.angle);
  return (t) => {
    const frame = {
      from: mix(old.from, from, t), start: mix(old.start, target.start, t),
      angle: mix(old.angle, angle, t), end: mix(old.end, target.end, t),
    };
    n._lineNow = t < 1 ? frame : undefined;
    return frame;
  };
}

/** The longest a single frame may carry a move forward, and how much lateness may be forgiven in all. */
const MAX_STEP_MS = 34;
const FORGIVEN_MS = 450;

/**
 * Run `step(t)` on every frame, t going from 0 to 1 over `duration` ms. A frame that
 * comes late moves things on by one ordinary step, not by all the time it missed: a
 * move that takes a moment longer looks smooth, one that skips ahead does not. The
 * allowance is limited, so a machine that is slow throughout still gets there.
 * Returns a function that stops it where it is.
 */
export function play(duration, step, done, nextFrame = requestAnimationFrame) {
  let last;
  let spent = 0;
  let spare = FORGIVEN_MS;
  let stopped = false;
  const frame = (now) => {
    if (stopped) return;
    const passed = last === undefined ? 0 : Math.max(0, now - last);
    const forgiven = Math.min(spare, Math.max(0, passed - MAX_STEP_MS));
    last = now;
    spare -= forgiven;
    spent += passed - forgiven;
    const t = Math.min(1, spent / duration);
    step(t);
    if (t < 1) nextFrame(frame);
    else done?.();
  };
  nextFrame(frame);
  return () => (stopped = true);
}

/** A restored path still holds the hidden layout. Set its geometry before fading it in. */
export function placeBranch(line, geometry, arrive) {
  line.attr("d", geometry);
  return arrive ? arrive(line) : line.attr("opacity", 1);
}

/** Storage can be blocked even when reading the localStorage property itself. */
export function turningPreference(on, host = window) {
  try {
    if (on === undefined) return host.localStorage.getItem("turn") !== "off";
    host.localStorage.setItem("turn", on ? "on" : "off");
  } catch {
    // The control still works in memory for this page.
  }
  return on ?? true;
}
