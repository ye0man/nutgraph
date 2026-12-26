import { parseVersion, rangeFloor } from "../../site/range.js";
import type { DeclaredPackage, Graph } from "../schema.js";

/**
 * A badge a maintainer can put in a README: where their project stands against
 * the library it is built on. Written to site/badge/ at build time, so it is a
 * static file at a stable URL and always says what the site says.
 */

export interface Badge {
  /** path under site/badge/, e.g. "owner/repo.svg" */
  file: string;
  label: string;
  message: string;
  tone: "good" | "bad" | "plain";
}

/**
 * How far behind, in the words the release-impact page uses: "current",
 * "minor behind", "2 majors behind", "ahead", "version unknown".
 */
export function standing(pkg: Pick<DeclaredPackage, "lag" | "range" | "registry" | "latest" | "resolved" | "accepts_latest" | "superseded_by">): Pick<Badge, "message" | "tone"> {
  if (pkg.superseded_by) return { message: "package replaced", tone: "bad" };
  switch (pkg.lag) {
    case "up_to_date":
      if (pkg.accepts_latest === false) return { message: "excludes latest", tone: "plain" };
      return { message: pkg.resolved ? "current" : "current line", tone: "good" };
    case "behind_patch":
      return { message: "patch behind", tone: "plain" };
    case "ahead":
      return { message: "ahead", tone: "good" };
    case "behind_minor":
      return { message: "minor behind", tone: "plain" };
    case "behind_major": {
      const floor = parseVersion(pkg.resolved) ?? rangeFloor(pkg.range, pkg.registry);
      const latest = parseVersion(pkg.latest);
      if (!floor || !latest) return { message: "breaking release behind", tone: "bad" };
      // While a library is 0.x, each minor is a breaking release.
      const gap = latest.major !== floor.major ? latest.major - floor.major : latest.minor - floor.minor;
      const unit = latest.major !== floor.major || latest.major > 0 ? "major" : "minor";
      return gap > 0
        ? { message: `${gap} ${unit}${gap > 1 ? "s" : ""} behind`, tone: "bad" }
        : { message: "breaking release behind", tone: "bad" };
    }
    default:
      return { message: "version unknown", tone: "plain" };
  }
}

/** A node id as a path: "owner/repo" stays two segments; anything odd becomes a dash. */
export const badgePath = (id: string): string =>
  id
    .toLowerCase()
    .split("/")
    .map((part) => part.replace(/[^a-z0-9._-]+/g, "-").replace(/^\.+/, "") || "-")
    .join("/");

/** One badge per project for the library it is built on, and one per further dependency. */
export function buildBadges(graph: Graph): Badge[] {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const badges: Badge[] = [];
  for (const e of graph.edges) {
    if (e.type !== "depends_on") continue;
    const lead = e.packages?.[0];
    const target = byId.get(e.to);
    const from = byId.get(e.from);
    if (!lead || !target || !from || from.type === "mint_instance") continue;
    const badge = { label: target.name, ...standing(lead) };
    const dependency = badgePath(e.to);
    badges.push({ file: `${badgePath(e.from)}/${dependency}.svg`, ...badge });
    if (e.role === "primary") badges.push({ file: `${badgePath(e.from)}.svg`, ...badge });
  }
  return badges;
}

const TONES = { good: "#17705f", bad: "#b23a55", plain: "#5c6b66" };
const xml = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);
/** Verdana at 11px averages about 6.4px a character; close enough for a badge with slack either side. */
const width = (s: string): number => Math.round(s.length * 6.4) + 14;

export function renderBadge(b: Pick<Badge, "label" | "message" | "tone">): string {
  const left = width(b.label);
  const right = width(b.message);
  const total = left + right;
  const title = xml(`${b.label}: ${b.message}`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="20" role="img" aria-label="${title}">
<title>${title}</title>
<clipPath id="r"><rect width="${total}" height="20" rx="3"/></clipPath>
<g clip-path="url(#r)"><rect width="${left}" height="20" fill="#14221f"/><rect x="${left}" width="${right}" height="20" fill="${TONES[b.tone]}"/></g>
<g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11">
<text x="${left / 2}" y="14">${xml(b.label)}</text><text x="${left + right / 2}" y="14">${xml(b.message)}</text>
</g>
</svg>
`;
}
