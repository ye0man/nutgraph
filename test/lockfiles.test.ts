import assert from "node:assert/strict";
import { test } from "node:test";
import { DataQualityLog } from "../src/data-quality.js";
import type { CodeHost } from "../src/hosts/types.js";
import { resolveDependencies } from "../src/resolve/dependencies.js";
import { lockedVersion, lockfileFor } from "../src/resolve/lockfiles.js";
import { Node } from "../src/schema.js";

test("the lockfile beside a manifest governs it, else the workspace root's", () => {
  const paths = ["package-lock.json", "apps/web/package.json", "apps/api/package.json", "apps/api/yarn.lock", "Cargo.lock"];
  assert.equal(lockfileFor(paths, "package.json", "npm"), "package-lock.json");
  assert.equal(lockfileFor(paths, "apps/web/package.json", "npm"), "package-lock.json");
  assert.equal(lockfileFor(paths, "apps/api/package.json", "npm"), "apps/api/yarn.lock");
  assert.equal(lockfileFor(paths, "crates/x/Cargo.toml", "crates"), "Cargo.lock");
  assert.equal(lockfileFor(paths, "pyproject.toml", "pypi"), undefined);
  assert.equal(lockfileFor(["Cargo.lock", "rust/Cargo.lock"], "rust/lib/Cargo.toml", "crates"), "rust/Cargo.lock");
  assert.equal(lockfileFor([], "package.json", "npm"), undefined);
});

test("each lockfile format gives the pinned version", () => {
  const npm = JSON.stringify({
    packages: {
      "node_modules/@cashu/cashu-ts": { version: "4.11.0" },
      "node_modules/other/node_modules/@cashu/cashu-ts": { version: "2.0.0" },
      "node_modules/@cashu/crypto": { version: "0.3.4" },
    },
  });
  assert.equal(lockedVersion("package-lock.json", npm, "@cashu/cashu-ts"), "4.11.0");
  assert.equal(lockedVersion("package-lock.json", '{"dependencies":{"@cashu/cashu-ts":{"version":"0.9.0"}}}', "@cashu/cashu-ts"), "0.9.0");
  assert.equal(lockedVersion("package-lock.json", "not json", "@cashu/cashu-ts"), undefined);

  const pnpm = "packages:\n\n  '@cashu/cashu-ts@4.11.0':\n    resolution: {}\n  /@cashu/cashu-ts@3.6.1(typescript@5):\n    resolution: {}\n  '@cashu/crypto@0.3.4':\n";
  assert.equal(lockedVersion("pnpm-lock.yaml", pnpm, "@cashu/cashu-ts"), undefined);
  assert.equal(lockedVersion("pnpm-lock.yaml", pnpm, "@cashu/cashu-ts", "package.json", "^3"), "3.6.1");

  const yarn = '"@cashu/cashu-ts@^4.7.2":\n  version "4.15.0"\n  resolved "https://x"\n\n"@cashu/crypto@^0.3":\n  version "0.3.4"\n';
  assert.equal(lockedVersion("yarn.lock", yarn, "@cashu/cashu-ts"), "4.15.0");
  const berry = '"@cashu/cashu-ts@npm:^4.7.2":\n  version: 4.14.1\n  resolution: "x"\n';
  assert.equal(lockedVersion("apps/web/yarn.lock", berry, "@cashu/cashu-ts"), "4.14.1");

  const bun = '{ "packages": { "@cashu/cashu-ts": ["@cashu/cashu-ts@5.0.0-rc.4", "", {}, "sha512-x"] } }';
  assert.equal(lockedVersion("bun.lock", bun, "@cashu/cashu-ts"), "5.0.0-rc.4");

  const cargo = '[[package]]\nname = "cdk"\nversion = "0.18.8"\nsource = "registry"\n\n[[package]]\nname = "cdk-common"\nversion = "0.18.1"\n';
  assert.equal(lockedVersion("Cargo.lock", cargo, "cdk"), "0.18.8");
  assert.equal(lockedVersion("Cargo.lock", cargo, "cdk-sqlite"), undefined);
});

test("an edge carries what the dependent ships alongside what it declares", async (t) => {
  // Registry lookups for the newest release are not what this test is about.
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
  const node = (id: string, type: Node["type"]): Node => Node.parse({ id, type, name: id, repos: [id], status: "active" });
  const files: Record<string, string> = {
    "package-lock.json": JSON.stringify({ packages: { "node_modules/core-pkg": { version: "4.11.2" } } }),
  };
  const host: CodeHost = {
    id: "github",
    async fetchContents(r) {
      const dependencies = r === "o/app"
        ? [{ manager: "git", name: "core-pkg", requirements: "^4.0.0", manifest: "package.json", scope: "runtime" as const, repo: "o/core" }]
        : [];
      return { status: "ok", value: { dependencies, publishes: [], manifests: 1, failed: [] } };
    },
    async fetchRepoMeta() { return { status: "ok", value: { latestVersion: "4.11.3" } }; },
    async findSource() { return undefined; },
    listFiles: (r) => (r === "o/app" ? Object.keys(files) : []),
    readFile: async (_r, path) => files[path],
  };
  const { edges } = await resolveDependencies(
    [node("o/core", "core_lib"), node("o/app", "wallet")], host,
    { lookup: () => undefined, all: () => [] }, new DataQualityLog(), false,
  );
  // `git` has no lockfile convention, so nothing is claimed.
  assert.equal(edges[0]!.resolved_version, undefined);

  const { edges: npm } = await resolveDependencies(
    [node("o/core", "core_lib"), node("o/app", "wallet")],
    { ...host, async fetchContents(r) {
      const dependencies = r === "o/app"
        ? [{ manager: "npm", name: "core-pkg", requirements: "^4.0.0", manifest: "package.json", scope: "runtime" as const, repo: "o/core" }]
        : [];
      return { status: "ok", value: { dependencies, publishes: [], manifests: 1, failed: [] } };
    } },
    { lookup: () => undefined, all: () => [] }, new DataQualityLog(), false,
  );
  assert.equal(npm[0]!.lag, "behind_patch");
  assert.equal(npm[0]!.packages![0]!.lag, "behind_patch");
  assert.equal(npm[0]!.accepts_latest, true);
  assert.equal(npm[0]!.declared_range, "^4.0.0");
  assert.equal(npm[0]!.resolved_version, "4.11.2");
  assert.equal(npm[0]!.packages![0]!.resolved, "4.11.2");
});

test("workspace pins take precedence and incompatible or ambiguous versions stay unknown", () => {
  const npm = JSON.stringify({ packages: {
    "node_modules/core": { version: "4.0.0" },
    "apps/web/node_modules/core": { version: "3.0.0" },
  } });
  assert.equal(lockedVersion("package-lock.json", npm, "core", "apps/web/package.json", "^3"), "3.0.0");
  assert.equal(lockedVersion("package-lock.json", npm, "core", "apps/api/package.json", "^3"), undefined);
  const pnpm = "importers:\n  apps/web:\n    dependencies:\n      core: {version: 3.1.0}\npackages:\n  core@3.2.0: {}";
  assert.equal(lockedVersion("pnpm-lock.yaml", pnpm, "core", "apps/web/package.json", "^3"), "3.1.0");
  const cargo = [ "0.2.1", "0.2.3", "0.3.1" ].map((v) =>
    '[[package]]\nname = "cdk"\nversion = "' + v + '"\n').join("");
  assert.equal(lockedVersion("Cargo.lock", cargo, "cdk", "Cargo.toml", "0.2"), undefined);
  assert.equal(lockedVersion("Cargo.lock", cargo, "cdk", "Cargo.toml", "0.3"), "0.3.1");
});
