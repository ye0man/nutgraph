import assert from "node:assert/strict";
import { test } from "node:test";
import { DataQualityLog } from "../src/data-quality.js";
import { ForgejoHost } from "../src/hosts/forgejo.js";
import type { CodeHost } from "../src/hosts/types.js";
import { resolveDependencies } from "../src/resolve/dependencies.js";
import { resolveNutSupport } from "../src/ingest/nut-support.js";
import { Node } from "../src/schema.js";

const API = "https://forge.test/api/v1";
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

test("a Forgejo repo is read through the API: metadata, tree, manifests, and files", async (t) => {
  const seen: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const url = String(input);
    seen.push(url);
    const at = url.replace(`${API}/repos/o/finder`, "");
    if (at === "") return json({
      full_name: "o/finder", stars_count: 3, forks_count: 1, open_issues_count: 2, release_counter: 4,
      created_at: "2026-01-01T00:00:00Z", updated_at: "2026-02-01T00:00:00Z", archived: false,
      language: "Rust", website: "https://finder.example", default_branch: "trunk", fork: false,
    });
    if (at.startsWith("/tags")) return json([{ name: "v0.2.0" }, { name: "v0.3.0-rc.1" }, { name: "v0.1.0" }]);
    if (at.startsWith("/releases")) return json([{ published_at: "2026-01-20T00:00:00Z" }]);
    if (at.startsWith("/commits")) return json([{ commit: { committer: { date: "2026-02-02T00:00:00Z" } } }]);
    if (at.startsWith("/git/trees/trunk")) return json({
      total_count: 3,
      tree: [
        { path: "src", type: "tree", sha: "t1" },
        { path: "Cargo.toml", type: "blob", sha: "b1", size: 80 },
        { path: "src/dhke.rs", type: "blob", sha: "b2", size: 40 },
      ],
    });
    if (at === "/raw/Cargo.toml?ref=trunk") return new Response('[package]\nname = "finder"\nversion = "0.2.0"\n\n[dependencies]\ncdk = "0.18"\n');
    if (at === "/raw/src/dhke.rs?ref=trunk") return new Response("pub fn hash_to_curve() {}\n");
    return new Response(null, { status: 404 });
  });

  const host = new ForgejoHost({ api: API, refresh: true });
  const meta = await host.fetchRepoMeta("o/finder");
  assert.equal(meta.status, "ok");
  assert.deepEqual(meta.status === "ok" && meta.value, {
    stars: 3, forks: 1, openIssues: 2, releases: 4,
    createdAt: "2026-01-01T00:00:00Z", pushedAt: "2026-02-01T00:00:00Z",
    lastCommit: "2026-02-02T00:00:00Z", lastRelease: "2026-01-20T00:00:00Z",
    archived: false, language: "rust", forkOf: undefined, latestVersion: "0.2.0",
    movedTo: undefined, homepage: "https://finder.example",
  });

  const contents = await host.fetchContents("o/finder");
  assert.equal(contents.status, "ok");
  if (contents.status !== "ok") return;
  assert.equal(contents.value.manifests, 1);
  assert.deepEqual(contents.value.dependencies.map((d) => `${d.manager}:${d.name} ${d.requirements}`), ["crates:cdk 0.18"]);
  assert.deepEqual(host.listFiles("o/finder"), ["Cargo.toml", "src/dhke.rs"]);
  assert.equal(host.hasFile("o/finder", "nut-support.yaml"), false);
  assert.equal(await host.findSource("o/finder", /dhk/, /hash_to_curve/), "src/dhke.rs");
  // Everything went through the API; no web page was requested.
  assert.ok(seen.every((u) => u.startsWith(`${API}/`)));
});

test("a missing or empty repo is missing, and a page where JSON was expected is a failed read", async (t) => {
  let body: Response = new Response(null, { status: 404 });
  t.mock.method(globalThis, "fetch", async () => body.clone());
  const host = new ForgejoHost({ api: API, refresh: true });
  assert.equal((await host.fetchRepoMeta("o/gone")).status, "missing");
  body = json({ full_name: "o/empty", empty: true });
  assert.equal((await host.fetchRepoMeta("o/empty")).status, "missing");
  body = new Response("<!DOCTYPE html><title>Just a moment...</title>");
  assert.equal((await host.fetchRepoMeta("o/blocked")).status, "failed");
});

test("each pass places only its own host's projects, and can depend across hosts", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
  const node = (id: string, type: Node["type"], host: string): Node =>
    Node.parse({ id, type, name: id, repos: [id], status: "active", host });
  const nodes = [node("gh/core", "core_lib", "github"), node("gh/app", "wallet", "github"), node("fj/tool", "tool", "forgejo")];
  const fake = (id: string, deps: Record<string, string>): CodeHost => ({
    id,
    async fetchContents(r) {
      const to = deps[r];
      const dependencies = to
        ? [{ manager: "git", name: to, requirements: "git:main", manifest: "m", scope: "runtime" as const, repo: to }]
        : [];
      return { status: "ok", value: { dependencies, publishes: [], manifests: 1, failed: [] } };
    },
    async fetchRepoMeta() { return { status: "ok", value: {} }; },
    async findSource() { return undefined; },
  });
  const packages = { lookup: () => undefined, all: () => [] };
  const dq = new DataQualityLog();

  const first = await resolveDependencies(nodes, fake("github", { "gh/app": "gh/core" }), packages, dq, false, [], {
    elsewhere: new Set(["forgejo"]),
  });
  const tool = nodes[2]!;
  // The GitHub pass does not pronounce on a project another adapter will read.
  assert.equal(tool.linkage, undefined);
  assert.equal(nodes[1]!.linkage, "dependency");

  const second = await resolveDependencies(nodes, fake("forgejo", { "fj/tool": "gh/core" }), packages, dq, false, [], { ownOnly: true });
  assert.deepEqual(second.edges.map((e) => `${e.from} -> ${e.to}`), ["fj/tool -> gh/core"]);
  assert.equal(tool.linkage, "dependency");
  assert.equal(tool.primary_parent, "gh/core");
  // ...and the second pass leaves the first one's verdicts alone.
  assert.equal(nodes[1]!.linkage, "dependency");
  assert.equal(first.reachable + second.reachable, 3);
});

test("both hosts discover uncurated packages, leaving contested names unresolved", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
  const nodes = ["gh/sdk", "gh/app", "fj/sdk", "fj/app"].map((id) => Node.parse({
    id, name: id, repos: [id], type: id.endsWith("sdk") ? "library" : "wallet",
    host: id.startsWith("gh") ? "github" : "forgejo", status: "active",
  }));
  const adapter = (id: string, own: string, other: string): CodeHost => ({
    id,
    async fetchRepoMeta() {
      return { status: "ok", value: { latestVersion: id === "github" ? "1.2.0" : "1.3.0" } };
    },
    async findSource() { return undefined; },
    async fetchContents(repo) {
      const sdk = repo.endsWith("sdk");
      const pkg = (name: string) => ({ name, manager: "crates", manifest: "Cargo.toml" });
      return { status: "ok", value: {
        manifests: 1, failed: [],
        publishes: sdk ? [pkg(own), pkg("cashu-contested")] : [],
        dependencies: sdk ? [] : [other, "cashu-contested"].map((name) =>
          ({ ...pkg(name), scope: "runtime" as const, requirements: "1" })),
      } };
    },
  });
  const result = await resolveDependencies(nodes, adapter("github", "cashu-gh", "cashu-fj"),
    { lookup: () => undefined, all: () => [] }, new DataQualityLog(), true, [],
    { additional: [adapter("forgejo", "cashu-fj", "cashu-gh")] });
  assert.deepEqual(result.edges.map((e) => [e.from, e.to]), [["gh/app", "fj/sdk"], ["fj/app", "gh/sdk"]]);
  assert.deepEqual(result.edges.map((e) => e.latest_at_build), ["1.3.0", "1.2.0"]);
  assert.equal(result.readable, 4);
  assert.equal(result.metadataCoverage, 1);
});

test("Forgejo claims, manifests and source evidence use the actual default branch and host", async (t) => {
  const seen: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const url = String(input);
    seen.push(url);
    const repo = url.includes("/o/app") ? "o/app" : "o/direct";
    const at = url.replace(API + "/repos/" + repo, "");
    if (!at) return json({ full_name: repo, default_branch: "trunk" });
    if (at.startsWith("/git/trees/")) return json({ total_count: 3, tree:
      ["Cargo.toml", "src/dhke.rs", "nut-support.yaml"].map((path) => ({ path, type: "blob", sha: repo + path })) });
    if (at === "/raw/Cargo.toml?ref=trunk") return new Response(repo === "o/app"
      ? '[dependencies]\ncdk = "0.18"' : '[package]\nname="direct"');
    if (at === "/raw/nut-support.yaml?ref=trunk") return new Response("roles: { wallet: { nuts: [7] } }");
    if (at === "/raw/src/dhke.rs?ref=trunk") return new Response("fn hash_to_curve() {}");
    return new Response(null, { status: 404 });
  });
  const host = new ForgejoHost({ api: API, refresh: true });
  const nodes = ["o/direct", "o/app", "gh/core"].map((id) => Node.parse({
    id, name: id, repos: [id], host: id === "gh/core" ? "github" : "forgejo",
    type: id === "gh/core" ? "core_lib" : "wallet", status: "active",
  }));
  const dq = new DataQualityLog();
  const { edges } = await resolveDependencies(nodes, host, {
    lookup: (_, name) => name === "cdk" ? { registry: "crates", name, node: "gh/core" } : undefined,
    all: () => [],
  }, dq, true, [], { ownOnly: true });
  assert.equal(edges[0]?.sources[0]?.url, "https://forge.test/o/app/src/branch/trunk/Cargo.toml");
  assert.equal(nodes[0]?.sources.find((s) => s.kind === "source-scan")?.url,
    "https://forge.test/o/direct/src/branch/trunk/src/dhke.rs");
  const claims = await resolveNutSupport(nodes, new Set(["NUT-07"]), dq, true, { hasFile: () => false }, host);
  assert.deepEqual(claims.map((e) => e.from).sort(), ["o/app", "o/direct"]);
  assert.ok(claims.every((e) => e.to === "NUT-07" &&
    e.sources[0]?.url === "https://forge.test/" + e.from + "/src/branch/trunk/nut-support.yaml"));
  assert.ok(seen.every((url) => !url.includes("github")));
});
