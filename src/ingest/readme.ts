import type { Node, NodeStatus, NodeType, SourceRef } from "../schema.js";
import type { DataQualityLog } from "../data-quality.js";
import {
  forgejoRepoFromUrl,
  githubOwnerFromUrl,
  githubRepoFromUrl,
  isCodeHostUrl,
  normalizeNodeId,
  projectHomepage,
  slugify,
} from "../util.js";

export const AWESOME_CASHU_README =
  "https://raw.githubusercontent.com/cashubtc/awesome-cashu/main/README.md";

/** Canonical identity override, from ontology/projects.yaml. */
export interface ProjectOverride {
  id: string;
  name: string;
  type: NodeType;
  url?: string;
  /** Other URLs this project is known by (legacy names, redirects, doc sites). */
  url_aliases?: string[];
  aliases?: string[];
  status?: NodeStatus;
  primary_parent?: string;
  tier?: number;
  retired?: boolean;
  /** the project's GitHub repos (owner/name), when its URL is a website or it has more than one; the first is the main one */
  repos?: string[];
  /** somewhere to try it, when the README and the repo do not say */
  homepage?: string;
  /** where it runs; replaces what would be inferred */
  platforms?: string[];
}

/**
 * What kind of thing a project is beyond its type, from where the list files
 * it: "Projects / Marketplaces" -> marketplace. Only subsections that describe
 * the project are used; "Various nutcases" and language names say nothing.
 */
const SECTION_TAGS: Array<[RegExp, string]> = [
  [/marketplace/i, "marketplace"],
  [/messenger/i, "messenger"],
  [/llm|\bai\b/i, "ai-payments"],
  [/x-cashu|\b402\b/i, "http-402"],
  [/ln address|lightning address/i, "lightning-address"],
  [/redeem/i, "redeem"],
  [/p2pk|multi-?sig/i, "locked-tokens"],
  [/nostr|nip-?6[01]/i, "nostr"],
  [/on-chain|lightning wallets/i, "lightning-wallet"],
  [/discovery|audit/i, "mint-audit"],
  [/decoder/i, "decoder"],
];
export function sectionTags(section: string, subsection?: string): string[] {
  const where = `${section} / ${subsection ?? ""}`;
  return SECTION_TAGS.filter(([re]) => re.test(where)).map(([, tag]) => tag);
}

const RUNS_SOMEWHERE = new Set<NodeType>(["wallet", "app", "tool", "mint_software"]);

/** Store and install links name a platform outright. */
const STORE_LINKS: Array<[string, RegExp]> = [
  ["ios", /apps\.apple\.com|testflight\.apple\.com/i],
  ["android", /play\.google\.com|f-droid\.org|zapstore\.dev|apt\.izzysoft\.de|obtainium/i],
  ["extension", /chromewebstore\.google\.com|chrome\.google\.com\/webstore|addons\.mozilla\.org/i],
];
/** What a description says outright. Deliberately narrow: "for Android" counts, "mobile" does not. */
const PLATFORM_WORDS: Array<[string, RegExp]> = [
  ["ios", /\b(iOS|iPhone|iPad)\b/],
  ["android", /\bAndroid\b/],
  ["desktop", /\b(macOS|desktop (app|wallet|client)|Windows|Linux desktop)\b/i],
  ["extension", /\bbrowser extension\b|\bChrome extension\b|\bFirefox (extension|add-on)\b/i],
  ["web", /\b(web wallet|web app|PWA|progressive web app|in the browser)\b/i],
  ["cli", /\bCLI\b|\bcommand[- ]line\b/i],
];

/** Platforms an awesome-cashu line states, from its store links and its wording. */
export function platformsFromText(line: string): string[] {
  const found = [
    ...STORE_LINKS.filter(([, re]) => re.test(line)),
    ...PLATFORM_WORDS.filter(([, re]) => re.test(line.replace(/\]\([^)]*\)/g, "]"))),
  ].map(([name]) => name);
  return [...new Set(found)];
}

/** Curated README section handling, from ontology/sections.yaml. */
export interface SectionRules {
  /** Exact "Section / Subsection" categories that are not code projects; a
   * repo-less entry here is skipped rather than becoming a phantom node. */
  nonProjectSections: string[];
}

interface RawEntry {
  rawName: string;
  url: string;
  description: string;
  section: string;
  subsection?: string;
  /** the project's repo, when the entry links its website first and the code after */
  repoUrl?: string;
  /** code links that do not identify a single project repo */
  otherRepos?: string[];
  /** platforms the line states */
  platforms: string[];
}

const LINK_RE = /\[([^\]]*)\]\(([^)\s]+)\)/g;
/** Link text that says "this is the code for the project named at the start of the line". */
const REPO_LABEL = /^((github|git|gitlab|codeberg)( mirror)?|mirror|source|source code|code|repo|repository)$/i;
const isRepoUrl = (url: string): boolean => Boolean(githubRepoFromUrl(url) ?? forgejoRepoFromUrl(url));

/**
 * Many entries read "[Name](https://site) is ... [GitHub](https://github.com/o/r)".
 * The first link is where to try it; the labelled one is where the code is. A
 * code link with any other label ("built on [cdk](...)", "[Android](...)") may
 * be someone else's project or one of several, so it is reported, not used.
 */
export function trailingRepo(firstUrl: string, rest: string): { repoUrl?: string; otherRepos?: string[] } {
  if (isRepoUrl(firstUrl)) return {};
  const links = [...rest.matchAll(LINK_RE)]
    .map((m) => ({ label: stripMarkdown(m[1] ?? ""), url: (m[2] ?? "").trim() }))
    .filter((l) => isRepoUrl(l.url));
  const labelled = links.filter((l) => REPO_LABEL.test(l.label));
  const repos = new Set(labelled.map(({ url }) => {
    const gh = githubRepoFromUrl(url);
    return (gh ? `github:${gh}` : `forgejo:${forgejoRepoFromUrl(url)}`).toLowerCase();
  }));
  if (repos.size === 1) return { repoUrl: labelled[0]!.url };
  if (repos.size > 1) return { otherRepos: labelled.map((l) => l.url) };
  return links.length ? { otherRepos: links.map((l) => l.url) } : {};
}

const ITEM_RE = /^\s*-\s*\[([^\]]+)\]\(([^)]+)\)\s*(.*)$/;

function stripMarkdown(s: string): string {
  return s
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*?([^*]*)\*\*?/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * awesome-cashu writes each entry as a sentence whose subject is the link:
 * "[Minibits](url) is a mobile wallet." Without the link the rest is a
 * fragment, so drop the verb and let it stand as a description.
 */
export function describeEntry(rest: string): string {
  const text = stripMarkdown(rest)
    .replace(/^[\s:,–—-]+/, "")
    .replace(/^(?:is|are|was)\s+/i, "");
  return text ? text[0]!.toUpperCase() + text.slice(1) : text;
}

/**
 * What a README section says its entries are. Two sections need care:
 * "Wallets - Nostr NIP-60/61 support" lists Nostr clients and marketplaces that
 * hold ecash, which are apps, not wallets; and "Nostr Libraries" is a top-level
 * section of libraries.
 */
export function inferType(section: string, subsection: string | undefined, unmaintained: boolean): {
  type: NodeType;
  confident: boolean;
} {
  const s = section.toLowerCase();
  const sub = (subsection ?? "").toLowerCase();

  if (unmaintained) {
    if (sub === "mints") return { type: "mint_software", confident: true };
    if (sub === "wallets") return { type: "wallet", confident: true };
    if (sub === "libraries") return { type: "library", confident: true };
    return { type: "app", confident: false };
  }
  if (s.startsWith("wallets") && /nostr|nip-?6[01]/.test(s)) return { type: "app", confident: true };
  if (/\blibraries\b/.test(s)) return { type: "library", confident: true };
  if (s === "mints") return { type: "mint_software", confident: true };
  if (s.startsWith("wallets")) return { type: "wallet", confident: true };
  if (s === "libraries") return { type: "library", confident: true };
  if (s === "documentation web sites") return { type: "tool", confident: true };
  if (s === "tools") return { type: "tool", confident: true };
  if (s === "projects") return { type: "app", confident: true };
  return { type: "app", confident: false };
}

/**
 * Parse the awesome-cashu README into candidate nodes.
 *
 * This is deliberately dumb: it maps prose sections to types and URLs to ids,
 * then lets ontology/projects.yaml correct the cases where that is wrong. It
 * records every uncertainty in the data-quality log.
 */
export function parseReadme(
  markdown: string,
  overrides: ProjectOverride[],
  rules: SectionRules,
  dq: DataQualityLog,
): { nodes: Node[]; entries: RawEntry[] } {
  const overrideByUrl = new Map<string, ProjectOverride>();
  const overrideByName = new Map<string, ProjectOverride>();
  for (const o of overrides) {
    if (o.url) overrideByUrl.set(o.url, o);
    for (const u of o.url_aliases ?? []) overrideByUrl.set(u, o);
    overrideByName.set(o.name.toLowerCase(), o);
    for (const a of o.aliases ?? []) overrideByName.set(a.toLowerCase(), o);
  }

  const lines = markdown.split(/\r?\n/);
  let section = "";
  let subsection: string | undefined;
  const entries: RawEntry[] = [];

  for (const line of lines) {
    const h2 = line.match(/^##\s+(.*)$/);
    const h34 = line.match(/^#{3,4}\s+(.*)$/);
    if (h2) {
      section = stripMarkdown(h2[1] ?? "");
      subsection = undefined;
      continue;
    }
    if (h34) {
      subsection = stripMarkdown(h34[1] ?? "");
      continue;
    }
    const m = line.match(ITEM_RE);
    if (!m) continue;
    const rawName = stripMarkdown(m[1] ?? "");
    const url = (m[2] ?? "").trim();
    const description = describeEntry(m[3] ?? "");
    entries.push({
      rawName, url, description, section, subsection,
      ...trailingRepo(url, m[3] ?? ""),
      platforms: platformsFromText(line),
    });
  }

  const byId = new Map<string, Node>();
  const loggedRedirects = new Set<string>();

  for (const e of entries) {
    if (!e.url) {
      dq.add({
        code: "README_PARSE_NO_URL",
        severity: "warn",
        subject: e.rawName,
        detail: `Entry in "${e.section}" had no URL.`,
      });
      continue;
    }

    const override = overrideByUrl.get(e.url) ?? overrideByName.get(e.rawName.toLowerCase());
    if (override?.url && override.url !== e.url && (override.url_aliases ?? []).includes(e.url)) {
      const key = `${e.url}|${override.id}`;
      if (!loggedRedirects.has(key)) {
        loggedRedirects.add(key);
        dq.add({
          code: "IDENTITY_REDIRECT_MERGED",
          severity: "info",
          subject: normalizeNodeId(override.id),
          detail: `"${e.url}" resolved to the canonical project ${override.url}.`,
          suggestion: "Keep url_aliases current if the repo or canonical URL moves again.",
        });
      }
    }
    const repoSource = override?.url ?? e.repoUrl ?? e.url;
    const ghRepo = githubRepoFromUrl(repoSource);
    const fjRepo = forgejoRepoFromUrl(repoSource);
    // github.com/<owner> with no repo path is an org/user page, not a project.
    const ghOwner = !ghRepo && !fjRepo ? githubOwnerFromUrl(repoSource) : undefined;
    const isOrg = Boolean(ghOwner) && !override;

    let id: string;
    let host: string;
    let repos: string[];
    if (override?.repos?.length) {
      // Curated: a project whose code the line does not point at, or that lives in several repos.
      id = normalizeNodeId(override.id);
      host = "github";
      repos = override.repos.map(normalizeNodeId);
    } else if (override) {
      id = normalizeNodeId(override.id);
      [host, repos] = inferHostRepos(id, repoSource);
    } else if (ghRepo) {
      id = normalizeNodeId(ghRepo);
      host = "github";
      repos = [id];
    } else if (fjRepo) {
      id = normalizeNodeId(fjRepo);
      host = "forgejo";
      repos = [id];
    } else if (ghOwner) {
      id = `org:${ghOwner.toLowerCase()}`;
      host = "github";
      repos = [];
    } else {
      id = slugify(e.rawName);
      host = "none";
      repos = [];
    }

    const unmaintained = /unmaintained/i.test(e.section) || override?.status === "unmaintained";
    const inferred = inferType(e.section, e.subsection, unmaintained);
    const type: NodeType = override?.type ?? (isOrg ? "org" : inferred.type);
    const status: NodeStatus = override?.status ?? (unmaintained ? "unmaintained" : "active");
    const category = e.subsection ? `${e.section} / ${e.subsection}` : e.section;

    if (!repos.length && !isOrg && e.otherRepos?.length) {
      dq.add({
        code: "README_REPO_AMBIGUOUS",
        severity: "info",
        subject: id,
        detail: `"${e.rawName}" does not identify a single project repo among its code links (${e.otherRepos.slice(0, 3).join(", ")}).`,
        suggestion: "Label one project repo [GitHub] in awesome-cashu, or set the repo in ontology/projects.yaml.",
      });
    }

    // Section-aware filtering: a repo-less entry in a section that is inherently
    // not a code project (hosted decoders, testnut mints, status boards, ...) is
    // not a graph participant. Repo-backed entries in those sections are kept,
    // even on a host we cannot read (GitLab): they are projects without edges.
    if (!isOrg && repos.length === 0 && !isCodeHostUrl(repoSource) && rules.nonProjectSections.includes(category)) {
      dq.add({
        code: "README_NON_PROJECT_SKIP",
        severity: "info",
        subject: id,
        detail: `Skipped repo-less entry "${e.rawName}" in non-project section "${category}".`,
        suggestion: "Add a repo/override if this is a real project, or leave it out of the graph.",
      });
      continue;
    }

    const source: SourceRef = {
      kind: "curated",
      ref: "awesome-cashu README",
      url: AWESOME_CASHU_README,
      note: category,
    };

    const homepage = projectHomepage(override?.homepage) ?? projectHomepage(e.url);
    const existing = byId.get(id);
    if (existing) {
      existing.homepage ??= homepage;
      if (!existing.repos.length && repos.length) {
        existing.repos = repos;
        existing.host = host;
      }
      if (!existing.aliases.includes(e.rawName)) existing.aliases.push(e.rawName);
      if (!existing.description && e.description) existing.description = e.description;
      if (existing.tier === undefined && override?.tier !== undefined) existing.tier = override.tier;
      if (override?.retired) existing.retired = true;
      dq.add({
        code: "README_DUPLICATE_ID",
        severity: "info",
        subject: id,
        detail: `Merged duplicate README entry "${e.rawName}" (${e.url}).`,
        suggestion: "Confirm the merge; split into distinct ids in ontology/projects.yaml if wrong.",
      });
      continue;
    }

    if (!inferred.confident && !override && !unmaintained && !isOrg) {
      dq.add({
        code: "README_TYPE_INFERRED",
        severity: "info",
        subject: id,
        detail: `Type "${type}" inferred from section "${e.section}".`,
        suggestion: "Add a type override in ontology/projects.yaml if wrong.",
      });
    }
    if (!repos.length && !isOrg) {
      dq.add({
        code: "README_NO_REPO",
        severity: "warn",
        subject: id,
        detail: `No code host repo for "${e.rawName}" (${e.url}); dependencies cannot be derived.`,
        suggestion: "Add a repo/override, or accept it as a link-only node.",
      });
    }

    byId.set(id, {
      id,
      type,
      name: override?.name ?? e.rawName,
      host,
      repos,
      url: override?.url ?? e.url,
      ...(homepage ? { homepage } : {}),
      // Libraries are not "for" a platform in the sense a wallet is.
      ...(override?.platforms !== undefined || (RUNS_SOMEWHERE.has(type) && e.platforms.length)
        ? { platforms: override?.platforms ?? e.platforms }
        : {}),
      description: e.description,
      category,
      status,
      aliases: [...(override?.aliases ?? [])],
      tags: sectionTags(e.section, e.subsection),
      tier: override?.tier,
      retired: override?.retired ?? false,
      primary_parent: override?.primary_parent
        ? normalizeNodeId(override.primary_parent)
        : undefined,
      nuts: [],
      sources: override?.platforms !== undefined
        ? [source, { kind: "curated", ref: "ontology/projects.yaml", note: "platforms" }]
        : [source],
      metrics: {},
      scores: {},
    });
  }

  return { nodes: [...byId.values()], entries };
}

/**
 * For override entries the canonical `id` may differ from the underlying repo
 * (e.g. cdk-mintd lives in the cdk monorepo). The real repo always comes from
 * the URL; `id` is just the canonical node identity.
 */
function inferHostRepos(_id: string, url: string): [string, string[]] {
  const gh = githubRepoFromUrl(url);
  if (gh) return ["github", [gh]];
  const fj = forgejoRepoFromUrl(url);
  if (fj) return ["forgejo", [fj]];
  return ["none", []];
}
