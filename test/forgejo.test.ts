import assert from "node:assert/strict";
import { test } from "node:test";
import { DataQualityLog } from "../src/data-quality.js";
import { ForgejoHost } from "../src/hosts/forgejo.js";
import type { CodeHost } from "../src/hosts/types.js";
import { resolveDependencies } from "../src/resolve/dependencies.js";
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
