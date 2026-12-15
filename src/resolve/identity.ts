import type { Node } from "../schema.js";

/** Most canonical first: which node speaks for a repo, or owns a package name. */
export const TYPE_PREFERENCE: Array<Node["type"]> = [
  "core_lib",
  "binding",
  "library",
  "mint_software",
  "wallet",
  "app",
  "tool",
  "spec",
];

export function typeRank(type: Node["type"] | undefined): number {
  const i = type ? TYPE_PREFERENCE.indexOf(type) : -1;
  return i === -1 ? TYPE_PREFERENCE.length : i;
}

/**
 * Lowercased owner/repo -> the one node that speaks for it. A repo can back
 * several nodes (cdk and cdk-mintd; nutshell and its facets); metrics,
 * dependencies and NUT claims go to the canonical one only.
 */
export function canonicalByRepo(nodes: Node[]): Map<string, Node> {
  const out = new Map<string, Node>();
  for (const n of nodes) {
    if (n.type === "nut" || n.type === "org" || n.tags.includes("facet")) continue;
    for (const r of n.repos) {
      const repo = r.toLowerCase();
      const prev = out.get(repo);
      if (!prev || typeRank(n.type) < typeRank(prev.type)) out.set(repo, n);
    }
  }
  return out;
}
