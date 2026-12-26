import { parse as parseYaml } from "yaml";
import type { Edge, Node, SourceRef } from "../schema.js";
import type { DataQualityLog } from "../data-quality.js";
import { fileUrl, type CodeHost } from "../hosts/types.js";
import { canonicalByRepo } from "../resolve/identity.js";
import { fetchText, pMap } from "../util.js";

/** NUT support declaration shipped in a cashubtc repo. */
interface NutSupportFile {
  repo?: string;
  roles?: Record<string, { nuts?: Array<string | number> } | undefined>;
}

const ROLES: ReadonlySet<string> = new Set(["wallet", "mint", "library"]);
const MANIFEST = "nut-support.yaml";

/**
 * Read `nut-support.yaml` from every enabled repo in the graph that has one.
 *
 * Whether a repo has the file is read off the tree the dependency pass already
 * fetched, so looking in every repo costs a request only where the file exists.
 * Without that listing (a filtered run, a tree that could not be read) only
 * cashubtc-owned repos are tried, as before.
 *
 * The file is the repo owner's explicit claim of which NUTs the code implements,
 * by role. It is the second authority alongside the spec README tables: direct
 * implementers only, never inherited from a dependency. A missing file is not an
 * error (most repos do not have one yet).
 */
export async function resolveNutSupport(
  nodes: Node[],
  validNutIds: Set<string>,
  dq: DataQualityLog,
  refresh: boolean,
  primary: Partial<CodeHost> = {},
  secondary?: CodeHost,
): Promise<Edge[]> {
  // One repo can back several nodes (cdk and cdk-mintd): claims belong to the
  // canonical one, whatever order the nodes were discovered in.
  const hosts = secondary ? [primary, secondary] : [primary];
  const byRepo = hosts.flatMap((host) => {
    const id = host.id ?? "github";
    const repos = canonicalByRepo(nodes.filter((node) => node.host === id));
    return [...repos].map(([repo, node]) => ({ host, id, repo, node }));
  });

  const edges: Edge[] = [];
  const declared = new Set<string>();
  await pMap(byRepo, 4, async ({ host, id, repo, node }) => {
    const listed = host.hasFile?.(repo, MANIFEST);
    if (!(listed ?? (id === "github" && repo.startsWith("cashubtc/")))) return;
    const text = listed && host.readFile
      ? await host.readFile(repo, MANIFEST)
      : id === "github"
        ? await fetchText("https://raw.githubusercontent.com/" + repo + "/HEAD/" + MANIFEST, { refresh, silent: true })
        : undefined;
    if (!text) return; // no declaration in this repo

    let parsed: NutSupportFile | undefined;
    try {
      parsed = parseYaml(text) as NutSupportFile;
    } catch (err) {
      dq.add({
        code: "NUT_SUPPORT_PARSE_FAILED",
        severity: "warn",
        subject: `${repo}/${MANIFEST}`,
        detail: `Could not parse ${MANIFEST}: ${(err as Error).message}`,
        suggestion: "Fix the YAML; the repo's declarations were ignored this run.",
      });
      return;
    }

    const roles = parsed?.roles;
    if (!roles || typeof roles !== "object") {
      dq.add({
        code: "NUT_SUPPORT_PARSE_FAILED",
        severity: "warn",
        subject: `${repo}/${MANIFEST}`,
        detail: `${MANIFEST} has no "roles" map.`,
        suggestion: "Use roles: { wallet|mint|library: { nuts: [...] } }.",
      });
      return;
    }

    const source: SourceRef = {
      kind: "repo-declared",
      ref: MANIFEST,
      url: fileUrl(host, repo, MANIFEST),
    };

    for (const [role, spec] of Object.entries(roles)) {
      if (!ROLES.has(role)) {
        dq.add({
          code: "NUT_SUPPORT_UNKNOWN_ROLE",
          severity: "warn",
          subject: `${repo}/${MANIFEST}`,
          detail: `Unknown role "${role}".`,
          suggestion: `Use one of: ${[...ROLES].join(", ")}.`,
        });
        continue;
      }
      const list = spec && Array.isArray(spec.nuts) ? spec.nuts : [];
      for (const rawNut of list) {
        const nutId = normalizeNutId(rawNut);
        if (!nutId || !validNutIds.has(nutId)) {
          dq.add({
            code: "NUT_SUPPORT_UNKNOWN_NUT",
            severity: "info",
            subject: `${repo}/${MANIFEST}`,
            detail: `Role "${role}" declares ${JSON.stringify(rawNut)}, which is not a known NUT.`,
            suggestion: "Fix the NUT id, or rebuild after the spec adds it.",
          });
          continue;
        }
        declared.add(repo);
        edges.push({
          from: node.id,
          to: nutId,
          type: "implements",
          scope: [role],
          sources: [source],
          confidence: 0.95,
        });
      }
    }
  });

  dq.add({
    code: "NUT_SUPPORT_DECLARED",
    severity: "info",
    subject: MANIFEST,
    detail: declared.size
      ? `${declared.size} repo(s) declare their NUT support: ${[...declared].sort().slice(0, 12).join(", ")}.`
      : "No repo in the graph declares its NUT support yet.",
    suggestion: "See the README: any project can add the file to its repo.",
  });
  return edges;
}

/** Accept "07", "NUT-07", 7 -> "NUT-07". */
function normalizeNutId(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const match = String(value).trim().match(/^(?:NUT-)?(\d{1,2})$/i);
  if (!match) return undefined;
  return `NUT-${match[1]!.padStart(2, "0")}`;
}
