import assert from "node:assert/strict";
import { test } from "node:test";
import { DataQualityLog } from "../src/data-quality.js";
import { parseReadme, trailingRepo } from "../src/ingest/readme.js";

const parse = (line: string, nonProjectSections: string[] = []) => {
  const dq = new DataQualityLog();
  const { nodes } = parseReadme(`## Tools\n### Mint Discovery and Audit\n${line}\n`, [], { nonProjectSections }, dq);
  return { node: nodes[0], codes: dq.all.map((i) => i.code) };
};

test("a website-first entry takes its repo from the labelled link, and keeps the website", () => {
  const { node, codes } = parse(
    "- [MintRadar](https://mintradar.org) monitors mints. [GitHub](https://github.com/hroomnik007/MintRadar)",
    ["Tools / Mint Discovery and Audit"],
  );
  assert.equal(node?.id, "hroomnik007/mintradar");
  assert.deepEqual(node?.repos, ["hroomnik007/mintradar"]);
  assert.equal(node?.url, "https://mintradar.org");
  assert.ok(!codes.includes("README_NO_REPO") && !codes.includes("README_NON_PROJECT_SKIP"));
});

test("a [Git] link to the Forgejo host counts", () => {
  assert.deepEqual(trailingRepo("https://imf.gg", "finds mints. [Git](https://git.cashu.dev/cashubtc/internet-mint-finder)"), {
    repoUrl: "https://git.cashu.dev/cashubtc/internet-mint-finder",
  });
});

test("code links that do not claim to be the project's repo are reported, not used", () => {
  const built = parse("- [Demo](https://demo.example) is built on [cdk](https://github.com/cashubtc/cdk).");
  assert.deepEqual(built.node?.repos, []);
  assert.ok(built.codes.includes("README_REPO_AMBIGUOUS") && built.codes.includes("README_NO_REPO"));

  const platforms = trailingRepo("https://bitchat.free", "[iOS](https://github.com/a/ios) and [Android](https://github.com/a/android)");
  assert.deepEqual(platforms, { otherRepos: ["https://github.com/a/ios", "https://github.com/a/android"] });
});

test("an entry whose first link is already a repo ignores later links", () => {
  assert.deepEqual(trailingRepo("https://github.com/o/r", "see [GitHub](https://github.com/x/y)"), {});
});
