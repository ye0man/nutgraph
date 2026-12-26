import assert from "node:assert/strict";
import { test } from "node:test";
import { GitHubHost, platformsFromPaths } from "../src/hosts/github.js";
import { parseReadme, platformsFromText, type ProjectOverride } from "../src/ingest/readme.js";
import { parseRepoManifests } from "../src/ingest/manifests.js";
import { DataQualityLog } from "../src/data-quality.js";
import { applyPresence } from "../src/resolve/dependencies.js";
import { Node } from "../src/schema.js";

const node = (extra: Partial<Node> = {}): Node =>
  Node.parse({ id: "o/r", type: "wallet", name: "r", repos: ["o/r"], url: "https://github.com/o/r", ...extra });

const listed = (line: string, overrides: ProjectOverride[] = []) =>
  parseReadme("## Wallets\n" + line, overrides, { nonProjectSections: [] }, new DataQualityLog()).nodes[0]!;
const canonical: ProjectOverride = { id: "o/r", name: "App", type: "wallet", url: "https://github.com/o/r" };

test("the original website survives canonical URLs and unavailable metadata", () => {
  const n = listed("- [App](https://app.example)", [canonical]);
  assert.equal(n.homepage, "https://app.example");
  applyPresence(n, { homepage: "https://other.example" }, undefined, []);
  assert.equal(n.homepage, "https://app.example");
  assert.equal(listed("- [Finder](https://imf.gg) [Git](https://git.cashu.dev/o/r)").homepage, "https://imf.gg");
  assert.equal(listed("- [App](https://bitbucket.org/o/r)").homepage, undefined);
  assert.equal(listed("- [App](https://github.com/o/r)\n- [App](https://app.example) [GitHub](https://github.com/o/r)").homepage, "https://app.example");
});

test("curated platforms replace text and build hints, including an empty override", () => {
  for (const platforms of [["ios"], []]) {
    const n = listed("- [App](https://github.com/o/r) for Android", [{ ...canonical, platforms }]);
    applyPresence(n, {}, undefined, ["android"]);
    assert.deepEqual(n.platforms, platforms);
    assert.ok(!n.sources.some((s) => s.kind === "inferred"));
  }
});

test("CLI inference requires a command entry point", () => {
  const check = (path: string, text: string, files: string[] = []) => {
    const n = node({ type: "tool" });
    const parsed = parseRepoManifests([{ path, text }]);
    applyPresence(n, {}, { status: "ok", value: { ...parsed, manifests: 1 } }, platformsFromPaths([path, ...files]));
    return n.platforms;
  };
  const cargo = '[package]\nname="sample"\nversion="1.0.0"\n';
  const python = '[project]\nname="sample"\nversion="1.0"\n';
  assert.equal(check("Cargo.toml", cargo + '[lib]\npath="src/lib.rs"'), undefined);
  assert.equal(check("pyproject.toml", python), undefined);
  assert.deepEqual(check("Cargo.toml", cargo, ["src/main.rs"]), ["cli"]);
  assert.deepEqual(check("Cargo.toml", cargo + '[[bin]]\nname="run"'), ["cli"]);
  assert.deepEqual(check("pyproject.toml", python + '[project.scripts]\nrun="app:main"'), ["cli"]);
});

test("REST metadata preserves homepage and topics when GraphQL cannot see the repo", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: string) => Response.json(url.endsWith("/graphql")
    ? { errors: [{ type: "NOT_FOUND" }] }
    : { stargazers_count: 1, homepage: " https://site.example ", topics: ["Cashu", "WALLET"] }));
  const result = await new GitHubHost({ token: "fixture", refresh: true }).fetchRepoMeta("example/presence-fixture");
  assert.equal(result.status, "ok");
  assert.equal(result.value.homepage, "https://site.example");
  assert.deepEqual(result.value.topics, ["cashu", "wallet"]);
});

test("build files say what a repo targets; examples and vendored trees do not", () => {
  assert.deepEqual(
    platformsFromPaths(["ios/App.xcodeproj/project.pbxproj", "android/app/build.gradle", "src/main.ts"]),
    ["ios", "android"],
  );
  assert.deepEqual(platformsFromPaths(["index.html", "vite.config.ts", "src-tauri/tauri.conf.json"]), ["desktop", "web"]);
  assert.deepEqual(platformsFromPaths(["examples/ios/Demo.xcodeproj/project.pbxproj", "docs/index.html"]), []);
});

test("an awesome-cashu line states platforms through store links and plain words", () => {
  assert.deepEqual(
    platformsFromText("- [X](https://x.app) is a wallet. [App Store](https://apps.apple.com/app/x) [Play](https://play.google.com/store/apps/x)"),
    ["ios", "android"],
  );
  assert.deepEqual(platformsFromText("- [Y](https://github.com/a/y) is a Cashu wallet CLI and daemon."), ["cli"]);
  assert.deepEqual(platformsFromText("- [Z](https://z.dev) is a browser extension for Android users."), ["android", "extension"]);
  // A word inside a URL is not a statement about the project.
  assert.deepEqual(platformsFromText("- [W](https://github.com/a/android-thing) is a library."), []);
  assert.deepEqual(platformsFromText("- [V](https://v.io) is a mobile wallet."), []);
});

test("homepage prefers the listed website, then the repo's own, and is never a code host", () => {
  const listed = node({ url: "https://minibits.cash" });
  applyPresence(listed, { homepage: "https://other.example" }, undefined, []);
  assert.equal(listed.homepage, "https://minibits.cash");

  const fromRepo = node();
  applyPresence(fromRepo, { homepage: "https://wallet.example", topics: ["cashu"] }, undefined, []);
  assert.equal(fromRepo.homepage, "https://wallet.example");
  assert.deepEqual(fromRepo.topics, ["cashu"]);
  assert.ok(fromRepo.sources.some((s) => s.kind === "repo-homepage"));

  const none = node();
  applyPresence(none, { homepage: "https://github.com/o/r#readme" }, undefined, []);
  assert.equal(none.homepage, undefined);
});

test("platforms from build files are added to what was stated, and marked as inferred", () => {
  const n = node({ platforms: ["ios"] });
  applyPresence(n, {}, undefined, ["ios", "android"]);
  assert.deepEqual(n.platforms, ["ios", "android"]);
  assert.match(n.sources.find((s) => s.kind === "inferred")!.note!, /platforms: android/);

  const lib = node({ type: "library" });
  applyPresence(lib, {}, undefined, ["web"]);
  assert.equal(lib.platforms, undefined);
});
