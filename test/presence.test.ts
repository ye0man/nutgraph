import assert from "node:assert/strict";
import { test } from "node:test";
import { platformsFromPaths } from "../src/hosts/github.js";
import { platformsFromText } from "../src/ingest/readme.js";
import { applyPresence } from "../src/resolve/dependencies.js";
import { Node } from "../src/schema.js";

const node = (extra: Partial<Node> = {}): Node =>
  Node.parse({ id: "o/r", type: "wallet", name: "r", repos: ["o/r"], url: "https://github.com/o/r", ...extra });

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
