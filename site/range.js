/**
 * Version ranges, shared by the pipeline (src/resolve/versions.ts) and the
 * release-impact page, so "would this project pick up 5.0.0?" has one answer.
 *
 * Heuristic by design: anything that is not a version range (git refs, paths,
 * workspace links) returns null rather than a guess.
 */

const VERSION = /^[v=]*(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.\d+)?(?:-?((?:[a-z]|\d+[a-z-])[0-9a-z.-]*|\d+(?:\.\d+)*))?(?:\+.*)?$/i;

/** Parse "v1.2.3-rc.4" (missing parts are 0). Returns null if not a version. */
export function parseVersion(text) {
  const m = String(text ?? "").trim().match(VERSION);
  if (!m) return null;
  // Builds of a commit, not points on the version line: Go pseudo-versions
  // (v1.2.4-0.20250316134157-6b582d582f1c) and npm snapshots (0.0.0-nightly-2026...).
  const pre = m[4] ?? "";
  if (/(^|\.)\d{14}-[0-9a-f]{12}$/.test(pre)) return null;
  if (pre && !Number(m[1]) && !Number(m[2]) && !Number(m[3])) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2] ?? 0),
    patch: Number(m[3] ?? 0),
    pre: m[4] ? m[4].split(".") : [],
    parts: m[3] !== undefined ? 3 : m[2] !== undefined ? 2 : 1,
  };
}

/** Semver precedence: negative if a < b, 0 if equal, positive if a > b. */
export function compareVersions(a, b) {
  for (const k of ["major", "minor", "patch"]) if (a[k] !== b[k]) return a[k] - b[k];
  if (!a.pre.length || !b.pre.length) return b.pre.length - a.pre.length;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      if (Number(x) !== Number(y)) return Number(x) - Number(y);
    } else if (xn !== yn) {
      return xn ? -1 : 1; // numeric identifiers rank below alphanumeric ones
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

/** True if moving from a to b crosses a breaking boundary (a 0.x minor counts). */
export function isBreaking(a, b) {
  if (a.major !== b.major) return true;
  return a.major === 0 && a.minor !== b.minor;
}

const v = (major, minor = 0, patch = 0) => ({ major, minor, patch, pre: [], parts: 3 });

function caretCeiling(x) {
  if (x.major > 0 || x.parts === 1) return v(x.major + 1);
  if (x.minor > 0 || x.parts === 2) return v(0, x.minor + 1);
  return v(0, 0, x.patch + 1);
}

/** One comparator -> { min, max } with max exclusive unless `inclusive`. */
function bounds(op, ver, text, registry) {
  const wild = text.match(/^(\d+)(?:\.(\d+))?\.[x*]/i);
  if (wild) {
    const major = Number(wild[1]);
    if (wild[2] === undefined) return { min: v(major), max: v(major + 1) };
    return { min: v(major, Number(wild[2])), max: v(major, Number(wild[2]) + 1) };
  }
  if (!ver) return null;
  switch (op) {
    case "^":
      return { min: ver, max: caretCeiling(ver) };
    case "~":
    case "~>":
      return { min: ver, max: ver.parts === 1 ? v(ver.major + 1) : v(ver.major, ver.minor + 1) };
    case "~=": // PEP 440 compatible release
      return { min: ver, max: ver.parts === 3 ? v(ver.major, ver.minor + 1) : v(ver.major + 1) };
    case ">=":
      return { min: ver };
    case ">":
      return { min: ver, openMin: true };
    case "<":
      return { max: ver };
    case "<=":
      return { max: ver, inclusive: true };
    case "=":
    case "==":
    case "===":
      return { min: ver, max: ver, inclusive: true };
    case "":
      if (registry === "crates") return { min: ver, max: caretCeiling(ver) };
      if (registry === "npm" && ver.parts === 1) return { min: ver, max: v(ver.major + 1) };
      if (registry === "npm" && ver.parts === 2) return { min: ver, max: v(ver.major, ver.minor + 1) };
      return { min: ver, max: ver, inclusive: true };
    default:
      return null;
  }
}

function parseGroup(group, registry) {
  // Join operators to their version (">= 1.2" -> ">=1.2"), then split on commas/space.
  const tokens = group.replace(/([~^<>=!]+)\s+/g, "$1").split(/[\s,]+/).filter(Boolean);
  const out = [];
  for (const token of tokens) {
    const m = token.match(/^([~^<>=!]*)(.+)$/);
    if (!m) return null;
    if (m[1] === "!=") continue;
    const b = bounds(m[1], parseVersion(m[2]), m[2], registry);
    if (!b) return null;
    out.push(b);
  }
  return out.length ? out : null;
}

/**
 * Parse a declared requirement into OR-ed groups of AND-ed bounds.
 * Returns null when it is not a version range.
 */
export function parseRange(range, registry) {
  const s = String(range ?? "").trim();
  if (!s || s === "latest") return null;
  if (/^[*x]$/i.test(s)) return [[{}]];
  if (/^[a-z]/i.test(s) && !/^v\d/i.test(s)) return null; // git:, branch:, workspace:, ${var}...
  if (/\s-\s/.test(s)) return null;
  const groups = s.split("||").map((g) => parseGroup(g.trim(), registry));
  return groups.some((g) => !g) ? null : groups;
}

/** Lowest version a range allows, i.e. the version the project was written against. */
export function rangeFloor(range, registry) {
  const groups = parseRange(range, registry);
  if (!groups) return null;
  let floor = null;
  // With alternatives ("^3 || ^4"), the newest one describes the project best.
  for (const g of groups) {
    for (const b of g) if (b.min && (!floor || compareVersions(b.min, floor) > 0)) floor = b.min;
  }
  return floor;
}

/** Would this range accept `version`? true | false | null (cannot tell). */
export function acceptsVersion(range, version, registry) {
  const groups = parseRange(range, registry);
  const target = parseVersion(version);
  if (!groups || !target) return null;
  return groups.some((g) => {
    const inside = g.every((b) => {
      if (b.min) {
        const c = compareVersions(target, b.min);
        if (c < 0 || (c === 0 && b.openMin)) return false;
      }
      if (b.max) {
        const c = compareVersions(target, b.max);
        if (b.inclusive ? c > 0 : c >= 0) return false;
      }
      return true;
    });
    if (!inside || !target.pre.length) return inside;
    // Package managers only offer a pre-release to ranges that name that same release line.
    return g.some(
      (b) =>
        b.min?.pre.length &&
        b.min.major === target.major &&
        b.min.minor === target.minor &&
        b.min.patch === target.patch,
    );
  });
}
