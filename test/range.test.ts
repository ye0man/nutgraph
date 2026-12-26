import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptsVersion, rangeFloor } from "../site/range.js";
import { computeLag } from "../src/resolve/versions.js";

test("acceptsVersion follows each ecosystem's rules", () => {
  const cases: Array<[string, string, string, boolean | null]> = [
    ["^4.5.1", "4.14.1", "npm", true],
    ["^4.5.1", "5.0.0", "npm", false],
    ["4.0.0", "4.14.1", "npm", false], // npm: bare means exact
    ["0.17.1", "0.17.9", "crates", true], // cargo: bare means caret
    ["0.17.1", "0.18.8", "crates", false], // 0.x minor is breaking
    ["=0.17.2", "0.17.3", "crates", false],
    ["~3.5.0", "3.5.9", "npm", true],
    ["~3.5.0", "3.6.0", "npm", false],
    ["~=0.16.1", "0.16.5", "pypi", true],
    ["~=0.16.1", "0.17.0", "pypi", false],
    [">=0.17.0", "0.22.1", "pypi", true],
    [">=0.15,<0.17", "0.16.9", "pypi", true],
    [">=0.15,<0.17", "0.17.0", "pypi", false],
    ["^3.0.0 || ^4.0.0", "4.14.1", "npm", true],
    ["3.x", "3.7.2", "npm", true],
    ["*", "9.9.9", "npm", true],
    ["git:main", "1.0.0", "crates", null],
    ["workspace:*", "1.0.0", "npm", null],
    ["v0.0.0-20250316134157-6b582d582f1c", "0.7.0", "go", null],
    ["v1.2.4-0.20250316134157-6b582d582f1c", "1.3.0", "go", null],
    ["0.0.0-nightly-20261201121507-540cb2f", "2.0.1", "npm", null],
  ];
  for (const [range, version, registry, expected] of cases) {
    assert.equal(acceptsVersion(range, version, registry), expected, `${registry} ${range} accepts ${version}`);
  }
});

test("a pre-release is only offered to ranges on that pre-release line", () => {
  assert.equal(acceptsVersion("^4.0.0", "5.0.0-rc.15", "npm"), false);
  assert.equal(acceptsVersion(">=4.0.0", "5.0.0-rc.15", "npm"), false);
  assert.equal(acceptsVersion("^5.0.0-rc.4", "5.0.0-rc.15", "npm"), true);
});

test("computeLag separates breaking lag from lag a reinstall fixes", () => {
  const lag = (r: string, latest: string, reg = "npm") => computeLag(r, latest, reg).lag;
  assert.equal(lag("^3.5.0", "4.14.1"), "behind_major");
  assert.equal(lag("^4.5.1", "4.14.1"), "behind_minor");
  assert.equal(lag("0.17.1", "0.18.8", "crates"), "behind_major");
  assert.equal(lag(">=0.17.0", "0.22.1", "pypi"), "behind_minor"); // admits the latest
  assert.equal(lag("5.0.0-rc.4", "4.14.1"), "ahead");
  assert.equal(lag("^4.14.1", "4.14.1"), "up_to_date");
  assert.equal(lag("git:main", "4.14.1"), "unknown");
  assert.equal(computeLag("^4.5.1", "4.14.1", "npm").acceptsLatest, true);
});

test("rangeFloor describes the newest line a range targets", () => {
  assert.equal(rangeFloor("^3.0.0 || ^4.2.0", "npm")?.major, 4);
});

test("older pins never claim the newest patch, even when a reinstall would upgrade", () => {
  assert.deepEqual(computeLag("=0.18.2", "0.18.8", "crates"), { lag: "behind_patch", acceptsLatest: false });
  assert.deepEqual(computeLag("^1.2.0", "1.2.8", "npm", "1.2.3"), { lag: "behind_patch", acceptsLatest: true });
  assert.equal(computeLag("^1.0.0", "1.2.8", "npm", "1.2.8").lag, "up_to_date");
  assert.equal(computeLag("^1.2.0", "1.2.8", "npm").lag, "up_to_date");
  assert.equal(computeLag(">1.2.8", "1.2.8", "npm").lag, "ahead");
});
