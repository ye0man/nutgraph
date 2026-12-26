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

/** A restored path still holds the hidden layout. Set its geometry before fading it in. */
export function placeBranch(line, geometry, arrive) {
  line.interrupt().attr("d", geometry);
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
