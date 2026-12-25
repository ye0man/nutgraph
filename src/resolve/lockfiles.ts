import { compareVersions, parseVersion } from "../../site/range.js";

/**
 * What a project actually ships, as opposed to what its manifest would accept:
 * the version of a package pinned in the lockfile beside the manifest.
 *
 * Lockfiles are read with patterns, not parsers. They are machine-written, so
 * the shapes are stable, and a pattern that finds nothing yields "unknown"
 * rather than a wrong answer.
 */

/** Lockfiles each registry's tools write, most authoritative first. */
const LOCKS: Record<string, string[]> = {
  npm: ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "npm-shrinkwrap.json"],
  crates: ["Cargo.lock"],
};

/** The lockfile that governs a manifest: beside it, else at the repo root (a workspace). */
export function lockfileFor(paths: readonly string[], manifest: string, registry: string): string | undefined {
  const names = LOCKS[registry];
  if (!names) return undefined;
  const dir = manifest.includes("/") ? manifest.slice(0, manifest.lastIndexOf("/") + 1) : "";
  for (const prefix of dir ? [dir, ""] : [""]) {
    for (const name of names) if (paths.includes(prefix + name)) return prefix + name;
  }
  return undefined;
}

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** The newest of the versions found: a lockfile can hold several of one package. */
function newest(versions: Array<string | undefined>): string | undefined {
  const parsed = versions
    .filter((v): v is string => Boolean(v))
    .map((raw) => ({ raw, v: parseVersion(raw) }))
    .filter((x) => x.v);
  parsed.sort((a, b) => compareVersions(b.v!, a.v!));
  return parsed[0]?.raw;
}

/** The version of `pkg` a lockfile pins, or undefined if it does not say. */
export function lockedVersion(lockPath: string, text: string, pkg: string): string | undefined {
  const file = lockPath.slice(lockPath.lastIndexOf("/") + 1);
  const name = esc(pkg);
  const all = (re: RegExp): string[] => [...text.matchAll(re)].map((m) => m[1]!);

  if (file === "package-lock.json" || file === "npm-shrinkwrap.json") {
    try {
      const lock = JSON.parse(text) as {
        packages?: Record<string, { version?: string }>;
        dependencies?: Record<string, { version?: string }>;
      };
      // The project's own dependency first; a copy nested under another package is someone else's.
      const direct = lock.packages?.[`node_modules/${pkg}`]?.version ?? lock.dependencies?.[pkg]?.version;
      if (direct) return direct;
      const nested = Object.entries(lock.packages ?? {})
        .filter(([key]) => key.endsWith(`/node_modules/${pkg}`))
        .map(([, v]) => v.version);
      return newest(nested);
    } catch {
      return undefined;
    }
  }
  if (file === "pnpm-lock.yaml") {
    // v5: "/@scope/name/1.2.3:", v6+: "/@scope/name@1.2.3:" or "'@scope/name@1.2.3':"
    return newest(all(new RegExp(`^\\s+['"]?/?${name}[@/](\\d[^:'"()\\s]*)`, "gm")));
  }
  if (file === "yarn.lock") {
    // classic: `"@scope/name@^1":\n  version "1.2.3"`; berry: `"@scope/name@npm:^1":\n  version: 1.2.3`
    return newest(all(new RegExp(`^"?${name}@[^\\n]*:\\n\\s+version:? "?([^"\\n]+)"?`, "gm")));
  }
  if (file === "bun.lock") {
    return newest(all(new RegExp(`"${name}":\\s*\\[\\s*"${name}@(\\d[^"]*)"`, "g")));
  }
  if (file === "Cargo.lock") {
    return newest(all(new RegExp(`\\[\\[package\\]\\]\\s*\\nname = "${name}"\\s*\\nversion = "([^"]+)"`, "g")));
  }
  return undefined;
}
