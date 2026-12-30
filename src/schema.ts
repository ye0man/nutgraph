import { z } from "zod";

/**
 * Schema v1 for the nutgraph dataset.
 *
 * This is the contract shared by every stage of the pipeline (ingest -> resolve
 * -> score -> build), the static site, and the agent bundle. Treat it as frozen:
 * additive changes are fine, breaking changes require a version bump and a
 * migration note in DATA_QUALITY.md.
 */

export const SCHEMA_VERSION = "1.3.0";

export const NodeType = z.enum([
  "spec", // the protocol hub itself (the gravitational center)
  "nut", // an individual Cashu spec unit (NUT-00, NUT-11, ...)
  "core_lib", // first-class library implementing the spec (cashu-ts, cdk, ...)
  "binding", // language binding of a core lib (cdk-swift, cdk-python, ...)
  "library", // independent, non-core protocol library
  "mint_software", // software you can run as a mint
  "mint_instance", // a live mint reachable at a URL (identity = NUT-06 pubkey)
  "wallet",
  "app", // higher-level application / service / game / tool built on cashu
  "tool", // dev/ops tooling (decoders, auditors, benchmarks, ...)
  "org", // an organization / author
]);
export type NodeType = z.infer<typeof NodeType>;

export const EdgeType = z.enum([
  "implements", // project / mint -> nut
  "depends_on", // project -> project     (versioned, machine-derived)
  "binding_of", // binding -> core_lib
  "facet_of", // same-codebase role (mint/CLI wallet) -> canonical project
  "fork_of", // project -> project
  "runs", // mint_instance -> mint_software
  "maintained_by", // project -> org (the org owns its repo)
]);
export type EdgeType = z.infer<typeof EdgeType>;

export const NodeStatus = z.enum(["active", "unmaintained", "archived", "unknown"]);
export type NodeStatus = z.infer<typeof NodeStatus>;

export const SemverLag = z.enum([
  "up_to_date",
  "behind_patch",
  "behind_minor",
  "behind_major",
  "ahead", // declared range is ahead of the latest *stable* release (pre-release / unreleased major)
  "unknown",
]);
export type SemverLag = z.infer<typeof SemverLag>;

export const EdgeRole = z.enum(["primary", "secondary"]);
export type EdgeRole = z.infer<typeof EdgeRole>;

/**
 * What kind of reliance a dependency is:
 *   runtime  shipped with the project
 *   dev      tooling, tests or an example app only
 *   service  a container image run alongside it (e.g. a bundled mint)
 */
export const DependencyScope = z.enum(["runtime", "dev", "service"]);
export type DependencyScope = z.infer<typeof DependencyScope>;

/** One declared package behind a depends_on edge (an edge may aggregate several). */
export const DeclaredPackage = z.object({
  registry: z.string(),
  name: z.string(),
  range: z.string(),
  scope: DependencyScope,
  manifest: z.string(),
  /** Origin of the manifest for multi-repository projects. */
  repo: z.string().optional(),
  latest: z.string().optional(),
  lag: SemverLag,
  accepts_latest: z.boolean().optional(),
  /** the version the project's lockfile pins, where it has one we can read */
  resolved: z.string().optional(),
  /** the package that replaced this one; `latest` and `lag` are measured against it */
  superseded_by: z.string().optional(),
});
export type DeclaredPackage = z.infer<typeof DeclaredPackage>;

/**
 * Why a project sits where it does in the hierarchy, including why it has no
 * parent. Distinguishes "we could not look" from "we looked and found nothing".
 */
export const LinkageStatus = z.enum([
  "dependency", // has a depends_on edge to a Cashu project
  "fork", // a fork or vendored copy of a project in the graph
  "own_implementation", // carries its own Cashu cryptography: attaches to the spec
  "no_cashu_dependency", // manifests were read; none name a known Cashu package
  "no_manifest", // public repo, but nothing we can read dependencies from
  "repo_unavailable", // repo is deleted, private or empty
  "no_repo", // listed by website only
  "not_checked", // code host we have no adapter for, or the read failed
]);
export type LinkageStatus = z.infer<typeof LinkageStatus>;

/** Where a fact came from. Every computed edge carries at least one source. */
export const SourceRef = z.object({
  /** machine kind, e.g. "manifest" | "gh-dependency-graph" | "registry" | "code-search" | "curated" | "nostr" | "mint-probe" | "directory" */
  kind: z.string(),
  /** human-readable locator, e.g. "package.json" or an https URL */
  ref: z.string().optional(),
  url: z.string().optional(),
  note: z.string().optional(),
});
export type SourceRef = z.infer<typeof SourceRef>;

export const Metrics = z
  .object({
    stars: z.number().optional(),
    forks: z.number().optional(),
    contributors: z.number().optional(),
    open_issues: z.number().optional(),
    releases: z.number().optional(),
    last_commit: z.string().optional(), // ISO datetime
    last_release: z.string().optional(), // ISO datetime
    created_at: z.string().optional(), // ISO datetime
    archived: z.boolean().optional(),
    downloads: z.number().optional(), // registry downloads of the packages it publishes, last month
    uptime: z.number().optional(), // 0..1 over the last 30 days, mint instances, as a directory reports it
    recommenders: z.number().optional(), // distinct NIP-87 recommenders, mint instances
  })
  .partial();
export type Metrics = z.infer<typeof Metrics>;

export const Scores = z
  .object({
    popularity: z.number().optional(), // 0..1
    freshness: z.number().optional(), // 0..1
    rank: z.number().optional(), // 0..1 composite, already scaled by focus
    focus: z.number().optional(), // 1 = a Cashu project, lower = Cashu is one feature of it
    ring: z.number().int().optional(), // discrete orbit ring index
  })
  .partial();
export type Scores = z.infer<typeof Scores>;

export const Node = z.object({
  id: z.string(), // canonical slug: "cashubtc/cashu-ts" or "mint:<pubkey>" or "NUT-11"
  type: NodeType,
  name: z.string(),
  host: z.string().default("github"), // code host id; "none" for instances/nuts
  repos: z.array(z.string()).default([]),
  url: z.string().optional(),
  /** somewhere to try the project: its site or store page, never a code host */
  homepage: z.string().optional(),
  /** where it runs: ios | android | web | desktop | cli | extension. Inferred unless curated. */
  platforms: z.array(z.string()).optional(),
  /** topics the repo's owner tagged it with on its code host */
  topics: z.array(z.string()).optional(),
  description: z.string().optional(),
  language: z.string().optional(),
  category: z.string().optional(), // README section, for provenance of curated entries
  status: NodeStatus.default("unknown"),
  aliases: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  created_at: z.string().optional(),
  /** ecosystem layer: 0 spec, 1 nut, 2 core, 3 adjacent, 4 sdk, 5 app */
  tier: z.number().int().min(0).max(5).optional(),
  /** hidden from the viewer but kept in the dataset (e.g. superseded libraries) */
  retired: z.boolean().optional(),
  /** orbit attachment: which node this one clusters around in the radial layout */
  primary_parent: z.string().optional(),
  /** why this project is (or is not) attached to something; projects only */
  linkage: LinkageStatus.optional(),
  /** NUT ids this node implements: the targets of its `implements` edges, sorted */
  nuts: z.array(z.string()).default([]),
  network: z.string().optional(), // mint instances: mainnet | testnet | signet | regtest
  /** mint instances: the implementation the mint says it runs, as it spells it ("Nutshell", "cdk-mintd") */
  software: z.string().optional(),
  /** mint instances: the version it reports, without the implementation prefix ("0.22.1") */
  software_version: z.string().optional(),
  /** mint instances: units it mints or melts ("sat", "usd") */
  units: z.array(z.string()).optional(),
  /** provenance for the node's existence/discovery */
  sources: z.array(SourceRef).default([]),
  metrics: Metrics.default({}),
  scores: Scores.default({}),
});
export type Node = z.infer<typeof Node>;

export const Edge = z.object({
  from: z.string(),
  to: z.string(),
  type: EdgeType,
  role: EdgeRole.optional(),
  scope: z.array(z.string()).default([]), // e.g. ["crypto","wallet"]
  declared_range: z.string().optional(), // manifest range, e.g. "^0.15.0"
  resolved_version: z.string().optional(), // what the lockfile pins, for the lead package
  latest_at_build: z.string().optional(), // newest upstream version seen
  lag: SemverLag.optional(),
  /** would a fresh install of the declared range pick up `latest_at_build`? */
  accepts_latest: z.boolean().optional(),
  /** every package declaration this edge summarizes; the edge carries the most at-risk one */
  packages: z.array(DeclaredPackage).optional(),
  sources: z.array(SourceRef).default([]),
  confidence: z.number().min(0).max(1).default(1),
});
export type Edge = z.infer<typeof Edge>;

/** How current the underlying evidence is, as opposed to when the file was written. */
export const Freshness = z.object({
  /** newest commit seen on any tracked project */
  newest_activity: z.string().optional(),
  /** requests answered by an expired cached copy because a refetch failed */
  stale_requests: z.number(),
  /** age in hours of the oldest such copy, leaving out optional sources (download counts, third-party mint directories) */
  max_stale_hours: z.number(),
  /** share of reachable repos whose metadata was read this run */
  metadata_coverage: z.number(),
});
export type Freshness = z.infer<typeof Freshness>;

export const Graph = z.object({
  schema_version: z.literal(SCHEMA_VERSION),
  generated_at: z.string(),
  freshness: Freshness,
  counts: z.object({
    nodes: z.number(),
    edges: z.number(),
    by_type: z.record(z.string(), z.number()),
  }),
  nodes: z.array(Node),
  edges: z.array(Edge),
});
export type Graph = z.infer<typeof Graph>;

export const Manifest = z.object({
  schema_version: z.literal(SCHEMA_VERSION),
  generated_at: z.string(),
  pipeline_version: z.string(),
  counts: z.object({
    nodes: z.number(),
    edges: z.number(),
    by_type: z.record(z.string(), z.number()),
  }),
  freshness: Freshness,
  files: z.record(z.string(), z.string()),
  data_quality_issues: z.number().default(0),
});
export type Manifest = z.infer<typeof Manifest>;
