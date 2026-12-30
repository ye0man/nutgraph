import assert from "node:assert/strict";
import { test } from "node:test";
import { DataQualityLog } from "../src/data-quality.js";
import { resolveNutSupport } from "../src/ingest/nut-support.js";
import { inferType, parseReadme, sectionTags, trailingRepo } from "../src/ingest/readme.js";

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

test("distinct labelled repos are ambiguous, repeated links to one repo are not", () => {
  const { node, codes } = parse(
    "- [App](https://app.example) iOS [GitHub](https://github.com/a/ios) Android [GitHub](https://github.com/a/android)",
  );
  assert.deepEqual(node?.repos, []);
  assert.ok(codes.includes("README_REPO_AMBIGUOUS"));
  assert.deepEqual(trailingRepo("https://app.example", "[GitHub](https://github.com/A/App) [Source](https://github.com/a/app.git)"), {
    repoUrl: "https://github.com/A/App",
  });
  assert.ok(trailingRepo("https://app.example", "[GitHub](https://github.com/a/app) [Git](https://git.cashu.dev/a/app)").otherRepos);
});

test("skipped entries still report ambiguous code links", () => {
  const { node, codes } = parse("- [Tool](https://tool.example) [CLI](https://github.com/a/cli)", [
    "Tools / Mint Discovery and Audit",
  ]);
  assert.equal(node, undefined);
  assert.ok(codes.includes("README_REPO_AMBIGUOUS"));
  assert.ok(codes.includes("README_NON_PROJECT_SKIP"));
});

test("Forgejo repositories never trigger GitHub NUT manifest requests", async (t) => {
  const { node } = parse("- [Finder](https://imf.gg) [Git](https://git.cashu.dev/cashubtc/internet-mint-finder)");
  assert.ok(node);
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
  await resolveNutSupport([node], new Set(), new DataQualityLog(), true);
  assert.equal(fetch.mock.callCount(), 0);
});

test("Nostr clients that hold ecash are apps, and Nostr libraries are libraries", () => {
  assert.equal(inferType("Wallets", undefined, false).type, "wallet");
  assert.equal(inferType("Wallets- On-Chain/Lightning Wallets", undefined, false).type, "wallet");
  assert.equal(inferType("Wallets - Nostr NIP-60/61 support", undefined, false).type, "app");
  assert.equal(inferType("Nostr Libraries", undefined, false).type, "library");
  assert.equal(inferType("Libraries", "Rust", false).type, "library");
  assert.equal(inferType("Currently Unmaintained Projects", "Libraries", true).type, "library");
  assert.equal(inferType("Projects", "Marketplaces", false).type, "app");
});

test("a subsection that describes the project becomes a tag; a catch-all does not", () => {
  assert.deepEqual(sectionTags("Projects", "Marketplaces"), ["marketplace"]);
  assert.deepEqual(sectionTags("Projects", "LLM Purchase"), ["ai-payments"]);
  assert.deepEqual(sectionTags("Wallets - Nostr NIP-60/61 support"), ["nostr"]);
  assert.deepEqual(sectionTags("Projects", "Various nutcases"), []);
  assert.deepEqual(sectionTags("Libraries", "Rust"), []);
});

test("a mirror link counts as the repo, and curated repos place what the line cannot", () => {
  assert.deepEqual(
    trailingRepo("https://gitlab.com/g/openclaw", "skills. [GitHub mirror](https://github.com/g/openclaw)"),
    { repoUrl: "https://github.com/g/openclaw" },
  );
  const dq = new DataQualityLog();
  const { nodes } = parseReadme(
    "## Projects\n- [BitChat](https://bitchat.free) is a messenger ([iOS](https://github.com/p/bitchat); [Android](https://github.com/p/bitchat-android)).\n",
    [{ id: "p/bitchat", name: "BitChat", type: "app", url: "https://bitchat.free", repos: ["p/bitchat", "P/BitChat-Android"], platforms: ["ios", "android"] }],
    { nonProjectSections: [] },
    dq,
  );
  assert.equal(nodes[0]!.id, "p/bitchat");
  assert.deepEqual(nodes[0]!.repos, ["p/bitchat", "p/bitchat-android"]);
  assert.equal(nodes[0]!.url, "https://bitchat.free");
  assert.deepEqual(nodes[0]!.platforms, ["ios", "android"]);
  assert.ok(!dq.all.some((i) => i.code === "README_REPO_AMBIGUOUS" || i.code === "README_NO_REPO"));
});

test("a non-project section keeps entries with code on a host we cannot read", () => {
  const { nodes } = parseReadme(
    "## Tools\n### Audit\n- [vet](https://gitlab.com/g/vet) audits mints.\n- [Board](https://board.example) shows mints.\n",
    [],
    { nonProjectSections: ["Tools / Audit"] },
    new DataQualityLog(),
  );
  assert.deepEqual(nodes.map((n) => [n.id, n.homepage]), [["vet", undefined]]);
});
