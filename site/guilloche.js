/**
 * Guilloché: the interlaced line-work engraved on banknotes. Every rosette here
 * is computed from something in the graph, so no two projects share one.
 */

/**
 * A ring of `lines` interlaced closed curves between radii `inner` and `outer`.
 * `lobes` sets how many times the pattern repeats, `twist` how the curves weave.
 */
export function rosette({ outer, inner, lobes, lines = 12, twist = 0.35 }) {
  const mid = (outer + inner) / 2;
  const amp = (outer - inner) / 2;
  const steps = Math.max(120, lobes * 14);
  let d = "";
  for (let k = 0; k < lines; k++) {
    const phase = (2 * Math.PI * k) / lines;
    for (let i = 0; i <= steps; i++) {
      const t = (2 * Math.PI * i) / steps;
      const wave = (1 - twist) * Math.sin(lobes * t + phase) + twist * Math.sin(2 * lobes * t - phase);
      const r = mid + amp * wave;
      d += `${i ? "L" : "M"}${(r * Math.cos(t)).toFixed(1)} ${(r * Math.sin(t)).toFixed(1)}`;
    }
    d += "Z";
  }
  return d;
}

/** A project's own seal: same id, same pattern, every time. `hole` leaves room for a name. */
export function seal(id, outer, hole) {
  let h = 2166136261;
  for (const c of id) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  return rosette({
    outer,
    inner: outer * (hole ?? 0.28 + (h % 23) / 100),
    lobes: 5 + ((h >>> 5) % 12),
    lines: 9 + ((h >>> 10) % 7),
    twist: ((h >>> 14) % 50) / 100,
  });
}
