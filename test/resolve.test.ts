import assert from "node:assert/strict";
import { test } from "node:test";
import { DataQualityLog } from "../src/data-quality.js";
import type { CodeHost, RawDependency, RepoContents } from "../src/hosts/types.js";
import { normalizeMintUrl } from "../src/ingest/mints/probe.js";
import { parseNuts } from "../src/ingest/nuts.js";
import { resolveDependencies } from "../src/resolve/dependencies.js";
import { canonicalByRepo } from "../src/resolve/identity.js";
import type { PackageEntry } from "../src/resolve/packages.js";
import { Node } from "../src/schema.js";

const node = (id: string, type: Node["type"], extra: Partial<Node> = {}): Node =>
  Node.parse({ id, type, name: id, repos: [id], status: "active", ...extra });
// `docker` and `git` have no registry, so these tests never touch the network.
const dep = (name: string, extra: Partial<RawDependency> = {}): RawDependency => ({
  manager: "git", name, requirements: "git:main", manifest: "m", scope: "runtime", repo: name, ...extra,
});

interface FakeRepo extends Partial<RepoContents> {
  crypto?: string;
  movedTo?: string;
  forkOf?: string;
}
function fakeHost(repos: Record<string, FakeRepo>): CodeHost {
  return {
    id: "github",
    async fetchContents(r) {
      const x = repos[r];
      if (!x) return { status: "missing" };
      return { status: "ok", value: { dependencies: [], publishes: [], manifests: 1, failed: [], ...x } };
    },
    async fetchRepoMeta(r) {
      const x = repos[r];
      return x ? { status: "ok", value: { movedTo: x.movedTo, forkOf: x.forkOf } } : { status: "missing" };
    },
    async findSource(r) {
      return repos[r]?.crypto;
    },
  };
}
const noPackages = { lookup: (): PackageEntry | undefined => undefined, all: () => [] };

async function resolve(nodes: Node[], repos: Record<string, FakeRepo>, overrides = [] as Parameters<typeof resolveDependencies>[5]) {
  const dq = new DataQualityLog();
  const { edges } = await resolveDependencies(nodes, fakeHost(repos), noPackages, dq, false, overrides);
  return { edges, dq, at: (id: string) => nodes.find((n) => n.id === id)! };
}

test("an app nests under the most specific thing it ships with", async () => {
  const nodes = [node("o/core", "core_lib"), node("o/sdk", "library", { tier: 4 }), node("o/app", "app")];
  const r = await resolve(nodes, { "o/core": {}, "o/sdk": { dependencies: [dep("o/core")] }, "o/app": { dependencies: [dep("o/core"), dep("o/sdk")] } });
  assert.equal(r.at("o/app").primary_parent, "o/sdk");
  assert.equal(r.at("o/app").linkage, "dependency");
  assert.equal(r.edges.length, 3);
});

test("test fixtures do not make one core library a child of another", async () => {
  const nodes = [node("o/a", "core_lib"), node("o/b", "core_lib")];
  const r = await resolve(nodes, { "o/a": { dependencies: [dep("o/b", { scope: "dev" })] }, "o/b": {} });
  assert.equal(r.at("o/a").primary_parent, undefined);
  assert.equal(r.edges.length, 0);
});

test("unconnected projects say why", async () => {
  const nodes = [
    node("o/lib", "core_lib"), node("o/own", "wallet"), node("o/none", "app"), node("o/bare", "app"),
    node("o/gone", "app"), node("site", "app", { repos: [], host: "none" }), node("o/runs", "app"),
  ];
  const r = await resolve(nodes, {
    "o/lib": {}, "o/none": {}, "o/bare": { manifests: 0 },
    // its own crypto outranks the mint it happens to run in a container
    "o/own": { crypto: "src/dhke.zig", dependencies: [dep("o/lib", { scope: "service" })] },
    "o/runs": { dependencies: [dep("o/lib", { scope: "service" })] },
  });
  assert.equal(r.at("o/own").linkage, "own_implementation");
  assert.equal(r.at("o/own").primary_parent, "spec");
  assert.equal(r.at("o/runs").primary_parent, "o/lib");
  assert.equal(r.at("o/none").linkage, "no_cashu_dependency");
  assert.equal(r.at("o/bare").linkage, "no_manifest");
  assert.equal(r.at("o/gone").linkage, "repo_unavailable");
  assert.equal(r.at("o/gone").status, "unknown");
  assert.equal(r.at("site").linkage, "no_repo");
});

test("a dependency on a repo's old name still resolves", async () => {
  const nodes = [node("z/cashuswift", "library"), node("z/macadamia", "wallet")];
  const r = await resolve(nodes, {
    "z/cashuswift": {}, "z/cashu-swift": { movedTo: "z/cashuswift" }, "z/macadamia": { dependencies: [dep("z/cashu-swift")] },
  });
  assert.equal(r.at("z/macadamia").primary_parent, "z/cashuswift");
});

test("mutual dependencies cannot create a parent cycle", async () => {
  const nodes = [node("o/a", "app"), node("o/b", "app")];
  const r = await resolve(nodes, { "o/a": { dependencies: [dep("o/b")] }, "o/b": { dependencies: [dep("o/a")] } });
  assert.equal([r.at("o/a"), r.at("o/b")].filter((n) => n.primary_parent).length, 1);
});

test("overrides become curated edges, and a bad one is reported", async () => {
  const nodes = [node("o/lib", "core_lib"), node("o/app", "app")];
  const r = await resolve(nodes, { "o/lib": {}, "o/app": {} }, [
    { from: "o/app", to: "o/lib", evidence: "index.html" },
    { from: "o/nope", to: "o/lib", evidence: "x" },
  ]);
  assert.equal(r.edges[0]?.sources[0]?.kind, "curated");
  assert.equal(r.dq.all.filter((i) => i.code === "OVERRIDE_UNRESOLVED").length, 1);
});

test("a shared repo speaks through its core node, whatever the order", () => {
  const mintd = node("cashubtc/cdk-mintd", "mint_software", { repos: ["cashubtc/cdk"] });
  assert.equal(canonicalByRepo([mintd, node("cashubtc/cdk", "core_lib")]).get("cashubtc/cdk")?.id, "cashubtc/cdk");
});

test("a mint's path is part of its identity", () => {
  assert.equal(normalizeMintUrl("https://mint.minibits.cash/Bitcoin"), "https://mint.minibits.cash/Bitcoin");
  assert.equal(normalizeMintUrl("https://mint.hedwig.sh/"), "https://mint.hedwig.sh");
  assert.equal(normalizeMintUrl("https://a.b/api/v1/info"), "https://a.b/api");
  assert.equal(normalizeMintUrl("ftp://a.b"), undefined);
});

test("NUTs in the Legacy table are kept, with their own path", () => {
  const md = "### Mandatory\n| # | D |\n| - | - |\n| [00][00] | Models |\n### Optional\n| # | D | W | M |\n| - | - | - | - |\n| [07][07] | State | [cdk] | - |\n#### Wallets\n### Legacy\n| # | D | W | M |\n| - | - | - | - |\n| [11](legacy/11.md) | P2PK | [cdk] | - |\n";
  const nuts = parseNuts(md, new DataQualityLog());
  assert.deepEqual(nuts.map((n) => [n.id, n.standing, n.file]), [
    ["NUT-00", "mandatory", "00.md"], ["NUT-07", "optional", "07.md"], ["NUT-11", "legacy", "legacy/11.md"],
  ]);
});

test("a wallet that only runs a mint beside itself is not placed under that mint", async () => {
  const nodes = [node("o/mintd", "mint_software"), node("o/wallet", "wallet"), node("o/operator", "app")];
  const service = dep("o/mintd", { scope: "service", manifest: "docker-compose.yml" });
  const r = await resolve(nodes, { "o/mintd": {}, "o/wallet": { dependencies: [service] }, "o/operator": { dependencies: [service] } });
  assert.equal(r.at("o/wallet").primary_parent, undefined);
  assert.equal(r.at("o/wallet").linkage, "no_cashu_dependency");
  assert.ok(r.dq.all.some((e) => e.code === "SERVICE_ONLY_PARENT" && e.subject === "o/wallet"));
  // Something that deploys the mint does belong under it.
  assert.equal(r.at("o/operator").primary_parent, "o/mintd");
  // The edge itself is true and stays.
  assert.ok(r.edges.some((e) => e.from === "o/wallet" && e.to === "o/mintd"));
});
