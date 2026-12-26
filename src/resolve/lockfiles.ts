import { parse as parseYaml } from "yaml";
import { acceptsVersion, parseVersion } from "../../site/range.js";

/**
 * What a project actually ships, as opposed to what its manifest would accept:
 * the version of a package pinned in the lockfile beside the manifest.
 *
 * Only report pins attributable to the consuming declaration.
 */

/** Lockfiles each registry's tools write, most authoritative first. */
const LOCKS: Record<string, string[]> = {
  npm: ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "npm-shrinkwrap.json"],
  crates: ["Cargo.lock"],
};

/** The lockfile that governs a manifest: the nearest enclosing workspace. */
export function lockfileFor(paths: readonly string[], manifest: string, registry: string): string | undefined {
  const names = LOCKS[registry];
  if (!names) return undefined;
  const dir = manifest.includes("/") ? manifest.slice(0, manifest.lastIndexOf("/") + 1) : "";
  let prefix = dir;
  while (true) {
    for (const name of names) if (paths.includes(prefix + name)) return prefix + name;
    if (!prefix) return undefined;
    prefix = prefix.slice(0, prefix.lastIndexOf("/", prefix.length - 2) + 1);
  }
}

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** The version of `pkg` a lockfile pins, or undefined if it does not say. */
export function lockedVersion(lockPath: string, text: string, pkg: string, manifest?: string, range?: string): string | undefined {
  const file = lockPath.slice(lockPath.lastIndexOf("/") + 1);
  const root = lockPath.slice(0, lockPath.lastIndexOf("/") + 1);
  const relative = manifest?.slice(root.length) ?? "";
  const dir = relative.slice(0, relative.lastIndexOf("/") + 1);
  const registry = file === "Cargo.lock" ? "crates" : "npm";
  const unique = (values: string[]): string | undefined => {
    const matches = new Set(values.filter((v) => parseVersion(v) && (!range || acceptsVersion(range, v, registry) === true)));
    return matches.size === 1 ? [...matches][0] : undefined;
  };
  const name = esc(pkg);
  const all = (re: RegExp): string[] => [...text.matchAll(re)].map((m) => m[1]!);

  if (file === "package-lock.json" || file === "npm-shrinkwrap.json") {
    try {
      const lock = JSON.parse(text) as {
        packages?: Record<string, { version?: string }>;
        dependencies?: Record<string, { version?: string }>;
      };
      // Node searches the consuming workspace before hoisted copies.
      let prefix = dir;
      while (true) {
        const version = lock.packages?.[prefix + "node_modules/" + pkg]?.version;
        if (version) return unique([version]);
        if (!prefix) break;
        prefix = prefix.slice(0, prefix.lastIndexOf("/", prefix.length - 2) + 1);
      }
      const legacy = lock.dependencies?.[pkg]?.version;
      return legacy ? unique([legacy]) : undefined;
    } catch {
      return undefined;
    }
  }
  if (file === "pnpm-lock.yaml") {
    if (/^importers:/m.test(text)) {
      try {
        const importer = parseYaml(text)?.importers?.[dir.slice(0, -1) || "."];
        const pin = importer?.dependencies?.[pkg] ?? importer?.optionalDependencies?.[pkg] ?? importer?.devDependencies?.[pkg];
        const version = typeof pin === "string" ? pin : pin?.version;
        return typeof version === "string" ? unique([version.split(/[(_]/)[0]!]) : undefined;
      } catch {
        return undefined;
      }
    }
    // v5: "/@scope/name/1.2.3:", v6+: "/@scope/name@1.2.3:" or "'@scope/name@1.2.3':"
    return unique(all(new RegExp(`^\\s+['"]?/?${name}[@/](\\d[^:'"()\\s]*)`, "gm")));
  }
  if (file === "yarn.lock") {
    // classic: `"@scope/name@^1":\n  version "1.2.3"`; berry: `"@scope/name@npm:^1":\n  version: 1.2.3`
    return unique(all(new RegExp(`^"?${name}@[^\\n]*:\\n\\s+version:? "?([^"\\n]+)"?`, "gm")));
  }
  if (file === "bun.lock") {
    return unique(all(new RegExp(`"${name}":\\s*\\[\\s*"${name}@(\\d[^"]*)"`, "g")));
  }
  if (file === "Cargo.lock") {
    return unique(all(new RegExp(`\\[\\[package\\]\\]\\s*\\nname = "${name}"\\s*\\nversion = "([^"]+)"`, "g")));
  }
  return undefined;
}
