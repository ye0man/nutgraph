import { fileUrl } from "../hosts/types.js";
import type { DeclaredPackage, DependencyScope, Edge, LinkageStatus, Metrics, Node, SourceRef } from "../schema.js";
import type { DataQualityLog } from "../data-quality.js";
import type { CodeHost, HostRead, RawDependency, RepoContents, RepoMeta } from "../hosts/types.js";
import type { PackageEntry, PackageIndex } from "./packages.js";
import { latestVersion, monthlyDownloads, type RegistryId } from "../ingest/registries.js";
import { normalizeNodeId, pMap, projectHomepage } from "../util.js";
import { canonicalByRepo, typeRank } from "./identity.js";
import { lockedVersion, lockfileFor } from "./lockfiles.js";
import { computeLag } from "./versions.js";

export interface DependencyResolution {
  /** depends_on and fork_of */
  edges: Edge[];
  /** share of reachable repos whose metadata was read this run */
  metadataCoverage: number;
  /** the counts behind it, so passes over several hosts can be added up */
  reachable: number;
  readable: number;
}

/** Which nodes one pass is responsible for, when several code hosts are read. */
export interface PassScope {
  /** Read these hosts before resolving dependencies in either direction. */
  additional?: CodeHost[];
  /** hosts another pass reads: their projects are left alone here */
  elsewhere?: ReadonlySet<string>;
  /** this is not the main pass: touch only this host's own projects */
  ownOnly?: boolean;
}

/** A dependency asserted in overrides/edges.yaml. */
export interface EdgeOverride {
  from: string;
  to: string;
  registry?: string;
  package?: string;
  range?: string;
  scope?: DependencyScope;
  evidence: string;
}

/**
 * Any independent Cashu implementation has to contain the NUT-00 hash-to-curve
 * step, so finding it in a project's own source is what marks it as one.
 */
const CRYPTO_PATH = /crypt|dhk|blind|curve|nut-?_?00|cashu|ecash|(^|\/)(src\/)?(lib|main)\.\w+$/i;
const HASH_TO_CURVE = /hash_?to_?curve/i;

/** Names that are evidently Cashu packages, worth reporting when unmapped. */
const CASHU_NAME = /cashu|coco-|gonuts|dotnut|nutshell|nutmix|nutzap|moksha|(^|[/_.-])cdk(go|ffi)?([/_.-]|$)/i;
const NOT_CASHU = /^(@angular|aws-cdk|@aws-cdk|@cdktf|constructs)/i;
const isCashuName = (name: string): boolean => CASHU_NAME.test(name) && !NOT_CASHU.test(name);

/**
 * Read every repo, then derive edges from what was read. Reading and deriving
 * are separate so that matching can use facts from all repos: which packages
 * each one publishes, where it moved to, and what it was forked from.
 */
export async function resolveDependencies(
  nodes: Node[],
  host: CodeHost,
  packages: PackageIndex,
  dq: DataQualityLog,
  refresh: boolean,
  overrides: EdgeOverride[] = [],
  scope: PassScope = {},
): Promise<DependencyResolution> {
  const hosts = [host, ...(scope.additional ?? [])];
  const reads = await Promise.all(hosts.map((adapter) => readHost(nodes, adapter, dq)));
  const published = indexPublishedPackages(reads, packages);
  const metadata = new Map(reads.map((read) => [read.host.id, read.metas]));
  const elsewhere = new Set(hosts.slice(1).map((h) => h.id));
  const result: DependencyResolution = { edges: [], reachable: 0, readable: 0, metadataCoverage: 0 };
  for (const read of reads) {
    const pass = await resolvePass(nodes, read, published, metadata, packages, dq, refresh, overrides,
      read.host === host ? { ...scope, elsewhere: scope.elsewhere ?? elsewhere } : { ownOnly: true });
    result.edges.push(...pass.edges);
    result.reachable += pass.reachable;
    result.readable += pass.readable;
  }
  result.metadataCoverage = result.reachable ? result.readable / result.reachable : 0;
  return result;
}

async function readHost(nodes: Node[], host: CodeHost, dq: DataQualityLog) {
  const nodeOfRepo = canonicalByRepo(nodes.filter((n) => n.host === host.id));
  const filter = process.env.NUTGRAPH_REPOS?.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const limit = process.env.NUTGRAPH_LIMIT ? Number(process.env.NUTGRAPH_LIMIT) : undefined;
  const repos = (filter?.length ? filter : [...nodeOfRepo.keys()])
    .filter((r) => nodeOfRepo.has(r))
    .slice(0, limit);

  // Contents before metadata: if the token cannot see a repo, dependency reads
  // get first claim on the small anonymous API budget.
  const contents = new Map<string, HostRead<RepoContents>>();
  await pMap(repos, 6, async (repo) => void contents.set(repo, await host.fetchContents(repo)));
  const metas = new Map<string, HostRead<RepoMeta>>();
  await pMap(repos, 6, async (repo) => {
    const meta = await host.fetchRepoMeta(repo);
    metas.set(repo, meta);
    const node = nodeOfRepo.get(repo)!;
    // Contributor identities are unavailable, so use the primary count to avoid double counting.
    if (meta.status !== "ok" || repo !== node.repos[0]?.toLowerCase()) return;
    const contributors = await host.fetchContributors?.(repo);
    if (contributors !== undefined) node.metrics.contributors = contributors;
  });

  // Apply presence in configured order so network timing cannot choose a homepage.
  const position = (repo: string) => nodeOfRepo.get(repo)!.repos.findIndex((r) => r.toLowerCase() === repo);
  for (const repo of [...repos].sort((a, b) => position(a) - position(b))) {
    const meta = metas.get(repo)!;
    const read = contents.get(repo)!;
    const node = nodeOfRepo.get(repo)!;
    const secondary = position(repo) > 0;
    applyPresence(node, meta.status === "ok" ? meta.value : {}, read, host.platformHints?.(repo) ?? []);
    if (meta.status === "ok") applyMetrics(node, meta.value, secondary);
    if (meta.status === "ok" && meta.value.movedTo && !nodeOfRepo.has(meta.value.movedTo)) {
      nodeOfRepo.set(meta.value.movedTo, node);
      dq.add({
        code: "REPO_MOVED",
        severity: "info",
        subject: repo,
        detail: `The host redirects this repo to ${meta.value.movedTo}.`,
        suggestion: "Update the source list, or add a url_alias in ontology/projects.yaml.",
      });
    }
    if (meta.status === "missing") {
      if (!secondary && node.status === "active") node.status = "unknown";
      dq.add({
        code: "REPO_UNAVAILABLE",
        severity: "info",
        subject: repo,
        detail: "The repository is deleted, private or empty.",
        suggestion: "Remove the entry from awesome-cashu, or point it at the new location.",
      });
    } else if (meta.status === "failed") {
      dq.add({
        code: "METADATA_MISSING",
        severity: "warn",
        subject: repo,
        detail: "Could not read repo metadata this run.",
        suggestion: "Transient; the next run retries.",
      });
    }
    if (read.status === "ok" && read.value.failed.length) {
      dq.add({
        code: "MANIFEST_UNREADABLE",
        severity: "info",
        subject: repo,
        detail: `Could not read or parse: ${read.value.failed.slice(0, 5).join(", ")}.`,
      });
    }
  }

  await followMovedRepos(repos, contents, nodeOfRepo, host);
  return { host, repos, contents, metas, nodeOfRepo };
}

type HostData = Awaited<ReturnType<typeof readHost>>;

async function resolvePass(
  nodes: Node[],
  { host, repos, contents, metas, nodeOfRepo }: HostData,
  published: Map<string, PackageEntry>,
  metadata: Map<string, HostData["metas"]>,
  packages: PackageIndex,
  dq: DataQualityLog,
  refresh: boolean,
  overrides: EdgeOverride[],
  scope: PassScope,
): Promise<DependencyResolution> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  // A dependency may name a repo on another host; it is still a project we know.
  const anyRepo = canonicalByRepo(nodes);
  const mine = (n: Node): boolean =>
    scope.ownOnly ? n.host === host.id && n.repos.length > 0 : !(n.repos.length && scope.elsewhere?.has(n.host));

  const lookup = (d: RawDependency): PackageEntry | undefined => {
    const curated = packages.lookup(d.manager, d.name);
    if (curated) return curated;
    const target = d.repo ? (nodeOfRepo.get(d.repo) ?? anyRepo.get(d.repo)) : undefined;
    if (target) return { registry: d.manager as RegistryId, name: d.name, node: target.id };
    return published.get(`${d.manager}|${d.name.toLowerCase()}`);
  };

  const forkEdges: Edge[] = [];
  /** from -> to -> declarations */
  const declared: Declared = new Map();
  const unmapped = new Map<string, Set<string>>();

  for (const repo of repos) {
    const node = nodeOfRepo.get(repo)!;
    const read = contents.get(repo)!;
    const meta = metas.get(repo)!;
    forkEdges.push(...forkEvidence(host, node, repo, read, meta, packages, nodeOfRepo, byId));
    if (read.status !== "ok") continue;

    const own = new Set(read.value.publishes.map((p) => `${p.manager}|${p.name}`));
    for (const dep of read.value.dependencies) {
      if (own.has(`${dep.manager}|${dep.name}`)) continue;
      // Core modules, bindings and SDKs test against each other and against mints in
      // containers. That is interop testing, not a dependency on another project.
      if (dep.scope !== "runtime" && isCoreLayer(node)) continue;
      const entry = lookup(dep);
      if (!entry) {
        if (dep.manager !== "docker" && isCashuName(dep.name)) {
          const key = `${dep.manager}:${dep.name}`;
          (unmapped.get(key) ?? unmapped.set(key, new Set()).get(key)!).add(node.id);
        }
        continue;
      }
      const target = byId.get(entry.node);
      if (!target) {
        dq.add({
          code: "PACKAGE_TARGET_MISSING",
          severity: "info",
          subject: `${node.id} -> ${dep.name}`,
          detail: `Dependency "${dep.name}" maps to node "${entry.node}" which is not in the graph.`,
          suggestion: "Add the project to the list/ontology, or fix ontology/packages.yaml.",
        });
        continue;
      }
      // Nodes in one repo are roles of the same codebase, not dependents.
      if (target === node || sharesRepo(node, target)) continue;
      addUse(declared, node.id, target.id, { dep, entry, repo });
    }
  }

  for (const o of overrides) {
    const from = normalizeNodeId(o.from);
    const to = normalizeNodeId(o.to);
    const owner = byId.get(from);
    if (owner ? !mine(owner) : scope.ownOnly) continue; // another pass's project, or its complaint to make
    if (!byId.has(from) || !byId.has(to)) {
      dq.add({
        code: "OVERRIDE_UNRESOLVED",
        severity: "warn",
        subject: `${o.from} -> ${o.to}`,
        detail: `overrides/edges.yaml names "${byId.has(from) ? o.to : o.from}", which is not in the graph.`,
        suggestion: "Fix the id, or delete the override.",
      });
      continue;
    }
    if (repos.length !== nodeOfRepo.size && !repos.includes(from)) continue; // filtered test run
    const registry = o.registry ?? "git";
    const name = o.package ?? to;
    addUse(declared, from, to, {
      dep: {
        manager: registry,
        name,
        requirements: o.range ?? "git:unpinned",
        manifest: o.evidence,
        scope: o.scope ?? "runtime",
        curated: true,
      },
      entry: { registry: registry as RegistryId, name, node: to },
    });
  }

  for (const [name, users] of [...unmapped].sort((a, b) => b[1].size - a[1].size)) {
    dq.add({
      code: "PACKAGE_UNMAPPED",
      severity: "info",
      subject: name,
      detail: `Looks like a Cashu package, but no node owns it. Used by: ${[...users].slice(0, 6).join(", ")}.`,
      suggestion: "Map it in ontology/packages.yaml, or add the project that publishes it.",
    });
  }

  const latest = await latestVersions(declared, metadata, byId, refresh);
  const dependents = new Map<string, number>();
  for (const targets of declared.values()) {
    for (const to of targets.keys()) dependents.set(to, (dependents.get(to) ?? 0) + 1);
  }

  await resolveLocked(declared, byId, host);
  const edges: Edge[] = [];
  for (const [from, targets] of declared) {
    const source = byId.get(from)!;
    const group = [...targets].map(([to, uses]) => dependencyEdge(host, source, to, uses, latest));
    group.sort((a, b) => parentPreference(a, b, byId, dependents));
    group.forEach((e, i) => {
      e.role = i === 0 ? "primary" : "secondary";
    });
    edges.push(...group);
  }
  await countDownloads(repos, contents, metas, nodeOfRepo, packages, refresh);
  const all = [...edges, ...forkEdges];
  await placeProjects(nodes.filter(mine), all, contents, byId, host, dq);

  const reachable = repos.filter((r) => metas.get(r)!.status !== "missing");
  const readable = reachable.filter((r) => metas.get(r)!.status === "ok");
  return {
    edges: all,
    metadataCoverage: reachable.length ? readable.length / reachable.length : 0,
    reachable: reachable.length,
    readable: readable.length,
  };
}

/**
 * Package names the graph's own repos define, so that a wallet depending on
 * `coco-cashu-plugin-npc` links to whoever publishes it without curation. Only
 * recognizably Cashu names count (a library called "utils" proves nothing), and
 * a name two equally canonical projects define is left for a human.
 */
function indexPublishedPackages(
  reads: HostData[],
  curated: PackageIndex,
): Map<string, PackageEntry> {
  const owners = new Map<string, { node: Node; name: string; contested: boolean }>();
  for (const { repos, contents, metas, nodeOfRepo } of reads) {
    for (const repo of repos) {
      const read = contents.get(repo)!;
      const meta = metas.get(repo)!;
      if (read.status !== "ok" || (meta.status === "ok" && meta.value.forkOf)) continue;
      const node = nodeOfRepo.get(repo)!;
      for (const p of read.value.publishes) {
        if (p.internal || !isCashuName(p.name) || curated.lookup(p.manager, p.name)) continue;
        const key = `${p.manager}|${p.name.toLowerCase()}`;
        const prev = owners.get(key);
        if (!prev || typeRank(node.type) < typeRank(prev.node.type)) {
          owners.set(key, { node, name: p.name, contested: false });
        } else if (prev.node !== node && typeRank(node.type) === typeRank(prev.node.type)) {
          prev.contested = true;
        }
      }
    }
  }
  const out = new Map<string, PackageEntry>();
  for (const [key, o] of owners) {
    if (!o.contested) out.set(key, { registry: key.split("|")[0] as RegistryId, name: o.name, node: o.node.id });
  }
  return out;
}

/**
 * A repo is a fork if GitHub says so, or if it defines a package whose name
 * belongs to another project (a copied codebase that was pushed as a new repo).
 */
function forkEvidence(
  host: CodeHost,
  node: Node,
  repo: string,
  read: HostRead<RepoContents>,
  meta: HostRead<RepoMeta>,
  packages: PackageIndex,
  nodeOfRepo: Map<string, Node>,
  byId: Map<string, Node>,
): Edge[] {
  if (node.type === "core_lib" || node.type === "binding" || node.type === "spec") return [];
  const found = new Map<string, Edge>();
  const record = (to: Node | undefined, source: SourceRef, confidence: number, version?: string): void => {
    if (!to || to === node || to.type === "spec" || sharesRepo(node, to)) return;
    const prev = found.get(to.id);
    if (prev) {
      prev.sources.push(source);
      prev.declared_range ??= version;
      return;
    }
    found.set(to.id, {
      from: node.id,
      to: to.id,
      type: "fork_of",
      scope: [],
      ...(version ? { declared_range: version } : {}),
      sources: [source],
      confidence,
    });
  };
  if (meta.status === "ok" && meta.value.forkOf) {
    record(nodeOfRepo.get(meta.value.forkOf), { kind: "host-fork", ref: meta.value.forkOf }, 1);
  }
  if (read.status === "ok") {
    const seen = new Set<string>();
    for (const p of read.value.publishes) {
      if (p.internal) continue;
      const entry = packages.lookup(p.manager, p.name);
      const to = entry && byId.get(entry.node);
      if (!to || entry.genericName || seen.has(to.repos[0] ?? to.id)) continue;
      // One copied monorepo defines packages of several nodes; name it once.
      seen.add(to.repos[0] ?? to.id);
      record(to, manifestSource(host, repo, p.manifest, `defines ${p.name}`), 0.85, p.version);
    }
  }
  return [...found.values()];
}

function manifestSource(host: CodeHost, repo: string, manifest: string, note?: string): SourceRef {
  return {
    kind: "manifest",
    ref: manifest,
    url: fileUrl(host, repo, manifest),
    ...(note ? { note } : {}),
  };
}

type Uses = Array<{ dep: RawDependency; entry: PackageEntry; repo?: string; resolved?: string }>;
type Declared = Map<string, Map<string, Uses>>;

function addUse(declared: Declared, from: string, to: string, use: Uses[number]): void {
  const targets = declared.get(from) ?? declared.set(from, new Map()).get(from)!;
  (targets.get(to) ?? targets.set(to, []).get(to)!).push(use);
}

const packageKey = (e: PackageEntry): string => `${e.registry}|${e.supersededBy ?? e.name}`;

/** Newest release of every depended-on package: its registry, else its repo's tags. */
async function latestVersions(
  declared: Declared,
  metadata: Map<string, HostData["metas"]>,
  byId: Map<string, Node>,
  refresh: boolean,
): Promise<Map<string, string>> {
  const wanted = new Map<string, PackageEntry>();
  for (const targets of declared.values()) {
    for (const uses of targets.values()) for (const u of uses) wanted.set(packageKey(u.entry), u.entry);
  }
  const out = new Map<string, string>();
  await pMap([...wanted], 6, async ([key, entry]) => {
    const published = await latestVersion(entry.registry, entry.supersededBy ?? entry.name, refresh);
    const target = byId.get(entry.node);
    const repo = target?.repos[0]?.toLowerCase();
    const meta = target && repo ? metadata.get(target.host)?.get(repo) : undefined;
    const version = published ?? (meta?.status === "ok" ? meta.value.latestVersion : undefined);
    if (version) out.set(key, version.replace(/^v(?=\d)/, ""));
  });
  return out;
}

/**
 * What each dependent actually ships: the version its lockfile pins. A range
 * says what a fresh install would pick; the lockfile says what is deployed.
 */
async function resolveLocked(declared: Declared, byId: Map<string, Node>, host: CodeHost): Promise<void> {
  if (!host.listFiles || !host.readFile) return;
  const texts = new Map<string, Promise<string | undefined>>();
  await pMap([...declared], 6, async ([from, targets]) => {
    const paths = new Map<string, string[]>();
    for (const use of [...targets.values()].flat()) {
      const { dep } = use;
      const repo = use.repo ?? byId.get(from)?.repos[0]?.toLowerCase();
      if (!repo) continue;
      if (!paths.has(repo)) paths.set(repo, host.listFiles!(repo));
      const lock = lockfileFor(paths.get(repo)!, dep.manifest, dep.manager);
      if (!lock) continue;
      const key = repo + "\n" + lock;
      if (!texts.has(key)) texts.set(key, host.readFile!(repo, lock));
      const text = await texts.get(key);
      if (text) use.resolved = lockedVersion(lock, text, dep.name, dep.manifest, dep.requirements);
    }
  });
}

const COUNTED = new Set<Node["type"]>(["core_lib", "binding", "library"]);

/**
 * Registry downloads of what each library publishes: the packages its repo
 * defines, plus any curated to it. A much better sign of use than stars.
 */
async function countDownloads(
  repos: string[],
  contents: Map<string, HostRead<RepoContents>>,
  metas: Map<string, HostRead<RepoMeta>>,
  nodeOfRepo: Map<string, Node>,
  packages: PackageIndex,
  refresh: boolean,
): Promise<void> {
  const wanted = new Map<Node, Set<string>>();
  const want = (node: Node | undefined, registry: string, name: string): void => {
    if (!node || !COUNTED.has(node.type) || node.retired) return;
    (wanted.get(node) ?? wanted.set(node, new Set()).get(node)!).add(`${registry}|${name}`);
  };
  const byId = new Map([...nodeOfRepo.values()].map((n) => [n.id, n]));
  for (const p of packages.all()) {
    const node = byId.get(p.node);
    if (!node || p.supersededBy) continue;
    const repo = node.repos[0]?.toLowerCase();
    const read = repo && contents.get(repo);
    const meta = repo && metas.get(repo);
    if (!read || (meta && meta.status === "ok" && meta.value.forkOf)) continue;
    if (read.status === "ok" && read.value.publishes.some((pkg) =>
      pkg.internal && pkg.manager === p.registry && pkg.name.toLowerCase() === p.name.toLowerCase(),
    )) continue;
    want(node, p.registry, p.name);
  }
  for (const repo of repos) {
    const read = contents.get(repo)!;
    const meta = metas.get(repo)!;
    // A fork defines the same package names as its upstream; the downloads are not its own.
    if (read.status !== "ok" || (meta.status === "ok" && meta.value.forkOf)) continue;
    for (const p of read.value.publishes) {
      const curated = packages.lookup(p.manager, p.name);
      if (p.internal || (curated && curated.node !== nodeOfRepo.get(repo)!.id)) continue;
      want(nodeOfRepo.get(repo), p.manager, p.name);
    }
  }
  await pMap([...wanted], 4, async ([node, keys]) => {
    let total = 0;
    const counted: string[] = [];
    for (const key of keys) {
      const [registry, name] = key.split("|") as [string, string];
      const n = await monthlyDownloads(registry, name, refresh);
      if (n === undefined) continue;
      total += n;
      counted.push(`${registry}:${name} ${n}`);
    }
    if (!counted.length) return;
    node.metrics.downloads = total;
    node.sources.push({ kind: "registry", note: `downloads last month: ${counted.sort().join(", ")}` });
  });
}

const SCOPE_ORDER = { runtime: 0, dev: 1, service: 2 } as const;
const LAG_RISK = { behind_major: 0, behind_minor: 1, behind_patch: 2, ahead: 3, up_to_date: 4, unknown: 5 } as const;

/** Collapse a project's declarations of one target into an edge led by the riskiest. */
function dependencyEdge(host: CodeHost, source: Node, to: string, uses: Uses, latest: Map<string, string>): Edge {
  const packages = new Map<string, DeclaredPackage>();
  for (const { dep, entry, repo, resolved } of uses) {
    const newest = latest.get(packageKey(entry));
    const { lag, acceptsLatest } = computeLag(dep.requirements, newest, dep.manager, resolved);
    const key = `${dep.manager}|${dep.name}|${dep.requirements}|${dep.scope}|${dep.manifest}|${repo ?? ""}`;
    if (packages.has(key)) continue;
    packages.set(key, {
      registry: dep.manager,
      name: dep.name,
      range: dep.requirements,
      scope: dep.scope,
      manifest: dep.manifest,
      ...(source.repos.length > 1 && repo ? { repo } : {}),
      ...(resolved ? { resolved } : {}),
      ...(newest ? { latest: newest } : {}),
      lag,
      // A retired package can never resolve to its successor, whatever its range says.
      ...(entry.supersededBy
        ? { superseded_by: entry.supersededBy, accepts_latest: false }
        : acceptsLatest !== undefined
          ? { accepts_latest: acceptsLatest }
          : {}),
    });
  }
  const list = [...packages.values()].sort(
    (a, b) => SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope] || LAG_RISK[a.lag] - LAG_RISK[b.lag],
  );
  const lead = list[0]!;
  const repo = source.repos[0] ?? source.id;
  const manifests = [...new Map(list.map((p) => [(p.repo ?? repo) + "\n" + p.manifest, p])).values()].slice(0, 5);
  const curated = new Set(uses.filter((u) => u.dep.curated).map((u) => u.dep.manifest));
  return {
    from: source.id,
    to,
    type: "depends_on",
    scope: [...new Set(list.map((p) => p.scope))],
    declared_range: lead.range,
    ...(lead.resolved ? { resolved_version: lead.resolved } : {}),
    ...(lead.latest ? { latest_at_build: lead.latest } : {}),
    lag: lead.lag,
    ...(lead.accepts_latest !== undefined ? { accepts_latest: lead.accepts_latest } : {}),
    packages: list,
    sources: manifests.map((p) => ({
      ...manifestSource(host, p.repo ?? repo, p.manifest),
      ...(curated.has(p.manifest) ? { kind: "curated", note: "overrides/edges.yaml" } : {}),
    })),
    confidence: lead.scope === "service" ? 0.7 : lead.registry === "git" ? 0.85 : 0.95,
  };
}

/**
 * Which dependency a project nests under: what it ships with before what it
 * tests with, then the most specific layer. An app using coco and cashu-ts
 * belongs to coco; one using cdk-kotlin and cdk belongs to the Kotlin binding.
 */
function parentPreference(
  a: Edge,
  b: Edge,
  byId: Map<string, Node>,
  dependents: Map<string, number>,
): number {
  const layer = (e: Edge): number => {
    const n = byId.get(e.to)!;
    if (n.retired) return 9;
    if (n.type === "binding" || n.tier === 4) return 0;
    return 1 + typeRank(n.type);
  };
  const scope = (e: Edge): number => SCOPE_ORDER[e.packages![0]!.scope];
  return (
    scope(a) - scope(b) ||
    layer(a) - layer(b) ||
    (dependents.get(b.to) ?? 0) - (dependents.get(a.to) ?? 0)
  );
}

/** Set the orbit parent if there is none yet and it would not create a cycle. */
function attachTo(node: Node, parentId: string, byId: Map<string, Node>): void {
  if (node.primary_parent) return;
  for (let at: Node | undefined = byId.get(parentId); at; at = byId.get(at.primary_parent ?? "")) {
    if (at === node) return;
  }
  node.primary_parent = parentId;
}

/** Kinds that use a mint from the outside; mint software is never what they are built on. */
const RUNS_BESIDE = new Set<Node["type"]>(["wallet", "library"]);
const PLACED_TYPES = new Set<Node["type"]>(["library", "mint_software", "wallet", "app", "tool"]);

/**
 * Give each project its orbit parent and record why, strongest evidence first:
 * what it ships with, what it was copied from, its own implementation of the
 * protocol, and only then what it merely tests with or runs in a container.
 */
async function placeProjects(
  nodes: Node[],
  edges: Edge[],
  contents: Map<string, HostRead<RepoContents>>,
  byId: Map<string, Node>,
  host: CodeHost,
  dq?: DataQualityLog,
): Promise<void> {
  const out = new Map<string, Edge[]>();
  for (const e of edges) (out.get(e.from) ?? out.set(e.from, []).get(e.from)!).push(e);

  await pMap(nodes, 6, async (n) => {
    const mine = out.get(n.id) ?? [];
    // Edges are ordered by parentPreference, so the first match is the best one.
    const shipped = mine.find((e) => e.packages?.[0]?.scope === "runtime");
    const copied = mine.find((e) => e.type === "fork_of");
    // A wallet or library that only runs a mint beside itself (a test rig, a demo
    // stack) is not built on that mint. Its real library was not found: say so.
    const besideOnly = (e: Edge): boolean =>
      e.packages?.[0]?.scope === "service" && RUNS_BESIDE.has(n.type) && byId.get(e.to)?.type === "mint_software";
    const incidental = mine.find((e) => e.type === "depends_on" && !besideOnly(e));
    const beside = incidental ? undefined : mine.find((e) => e.type === "depends_on" && besideOnly(e));
    if (!PLACED_TYPES.has(n.type) || n.tags.includes("facet")) {
      if (shipped) attachTo(n, shipped.to, byId);
      return;
    }

    const place = (status: LinkageStatus, parent?: string): void => {
      n.linkage = status;
      if (parent) attachTo(n, parent, byId);
    };
    if (shipped) return place("dependency", shipped.to);
    if (copied) return place("fork", copied.to);
    if (n.primary_parent) return place("dependency"); // curated
    if (!n.repos.length) return place("no_repo");
    let checked = false;
    let incomplete = false;
    let manifests = 0;
    for (const name of n.repos) {
      const repo = name.toLowerCase();
      const read = contents.get(repo);
      if (!read || read.status === "failed") {
        incomplete = true;
        continue;
      }
      if (read.status !== "ok") continue;
      checked = true;
      manifests += read.value.manifests;
      const path = await host.findSource(repo, CRYPTO_PATH, HASH_TO_CURVE);
      if (path) {
        n.sources.push({
          kind: "source-scan",
          ref: path,
          url: fileUrl(host, repo, path),
          note: "implements NUT-00 hash-to-curve",
        });
        return place("own_implementation", "spec");
      }
    }
    if (incidental) return place("dependency", incidental.to);
    if (incomplete) return place("not_checked");
    if (!checked) return place("repo_unavailable");
    if (beside) {
      dq?.add({
        code: "SERVICE_ONLY_PARENT",
        severity: "warn",
        subject: n.id,
        detail: `The only Cashu dependency found is ${byId.get(beside.to)?.name ?? beside.to}, run as a service (${beside.packages?.[0]?.manifest}). A ${n.type} is not built on a mint, so it was left unplaced.`,
        suggestion: "Its library is probably vendored or loaded some other way: add the real dependency to overrides/edges.yaml.",
      });
    }
    place(manifests === 0 ? "no_manifest" : "no_cashu_dependency");
  });
}

/** Libraries other projects build on, whose own place must not hinge on test setups. */
function isCoreLayer(n: Node): boolean {
  return n.type === "core_lib" || n.type === "binding" || n.type === "library";
}

/**
 * Dependencies that name a repo we do not know may still be ours under an old
 * name (zeugmaster/cashu-swift -> cashuswift) or a fork of ours.
 */
async function followMovedRepos(
  repos: string[],
  contents: Map<string, HostRead<RepoContents>>,
  nodeOfRepo: Map<string, Node>,
  host: CodeHost,
): Promise<void> {
  const unknown = new Set<string>();
  for (const repo of repos) {
    const read = contents.get(repo)!;
    if (read.status !== "ok") continue;
    for (const d of read.value.dependencies) {
      if (d.repo && !nodeOfRepo.has(d.repo) && isCashuName(d.repo)) unknown.add(d.repo);
    }
  }
  await pMap([...unknown], 6, async (repo) => {
    const meta = await host.fetchRepoMeta(repo);
    if (meta.status !== "ok") return;
    const node = nodeOfRepo.get(meta.value.movedTo ?? "") ?? nodeOfRepo.get(meta.value.forkOf ?? "");
    if (node) nodeOfRepo.set(repo, node);
  });
}

function sharesRepo(a: Node, b: Node): boolean {
  if (a.host !== b.host) return false;
  const repos = new Set(a.repos.map((r) => r.toLowerCase()));
  return b.repos.some((r) => repos.has(r.toLowerCase()));
}

const HAS_PLATFORM = new Set<Node["type"]>(["wallet", "app", "tool", "mint_software"]);

/**
 * Where to try a project and what it runs on. The awesome-cashu line comes
 * first (a human wrote it), then what the repo's owner set, then what its files
 * show. Anything not stated by a human is recorded as inferred.
 */
export function applyPresence(
  node: Node,
  meta: RepoMeta,
  read: HostRead<RepoContents> | undefined,
  hints: string[],
): void {
  if (meta.topics?.length) node.topics = [...new Set([...(node.topics ?? []), ...meta.topics])];
  node.homepage ??= projectHomepage(node.url);
  const site = projectHomepage(meta.homepage);
  if (!node.homepage && site) {
    node.homepage = site;
    node.sources.push({ kind: "repo-homepage", url: site, note: "website set on the repo" });
  }
  if (!HAS_PLATFORM.has(node.type) || node.tags.includes("facet")) return;
  if (node.sources.some((s) => s.ref === "ontology/projects.yaml" && s.note === "platforms")) return;
  const stated = node.platforms ?? [];
  const inferred = hints.filter((p) => p !== "cli");
  // A package with a binary and no app shell is a command-line tool.
  if (!inferred.length && (hints.includes("cli") || (read?.status === "ok" && read.value.publishes.some((p) => p.cli)))) {
    if (node.type === "wallet" || node.type === "tool") inferred.push("cli");
  }
  const added = inferred.filter((p) => !stated.includes(p));
  if (added.length) {
    node.platforms = [...stated, ...added];
    node.sources.push({ kind: "inferred", note: `platforms: ${added.join(", ")} (from the repo's build files)` });
  }
}

/** The later of two ISO dates. */
const later = (a: string | undefined, b: string | undefined): string | undefined =>
  !a ? b : !b ? a : a > b ? a : b;

/**
 * A project that lives in several repos (an iOS app and an Android app) is one
 * project: its counts add up and its dates are the most recent of any of them.
 * Which repo is read first depends on the network, so this must not.
 */
function addMetrics(node: Node, meta: RepoMeta): void {
  const m = node.metrics;
  const sum = (a: number | undefined, b: number | undefined): number | undefined =>
    a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
  m.stars = sum(m.stars, meta.stars);
  m.forks = sum(m.forks, meta.forks);
  m.open_issues = sum(m.open_issues, meta.openIssues);
  m.releases = sum(m.releases, meta.releases);
  m.last_commit = later(m.last_commit, meta.lastCommit ?? meta.pushedAt);
  m.last_release = later(m.last_release, meta.lastRelease);
  for (const k of ["stars", "forks", "open_issues", "releases", "last_commit", "last_release"] as const) {
    if (m[k] === undefined) delete m[k];
  }
}

function applyMetrics(node: Node, meta: RepoMeta, secondary = false): void {
  if (node.repos.length > 1) {
    addMetrics(node, meta);
    if (secondary) return;
    // The main repo alone decides identity: age, language, archived.
    if (meta.createdAt) node.created_at = node.metrics.created_at = meta.createdAt;
    if (meta.archived !== undefined) node.metrics.archived = meta.archived;
    node.language ??= meta.language;
    if (meta.archived) node.status = "archived";
    return;
  }
  const m: Metrics = { ...node.metrics };
  if (meta.stars !== undefined) m.stars = meta.stars;
  if (meta.forks !== undefined) m.forks = meta.forks;
  if (meta.openIssues !== undefined) m.open_issues = meta.openIssues;
  if (meta.releases !== undefined) m.releases = meta.releases;
  if (meta.createdAt) {
    m.created_at = meta.createdAt;
    node.created_at = meta.createdAt;
  }
  const lastCommit = meta.lastCommit ?? meta.pushedAt;
  if (lastCommit) m.last_commit = lastCommit;
  if (meta.lastRelease) m.last_release = meta.lastRelease;
  if (meta.archived !== undefined) m.archived = meta.archived;
  node.metrics = m;
  node.language ??= meta.language;
  if (meta.archived) node.status = "archived";
}
