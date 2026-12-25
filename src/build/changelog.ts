import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { compareVersions, parseVersion } from "../../site/range.js";
import { path, readJson } from "../util.js";

/**
 * What changed between nightly builds, read from the dated graphs in
 * snapshots/. Published as data/changes.json and feed.xml, and shown on
 * site/changes.html.
 *
 * Snapshots are read loosely (only the few fields compared here), so graphs
 * written under an older schema version still work.
 */

export type ChangeKind =
  | "project_added"
  | "project_removed"
  | "status_changed"
  | "release"
  | "range_changed"
  | "dependency_added"
  | "dependency_removed"
  | "mint_seen"
  | "nut_added";

export interface ChangeEvent {
  kind: ChangeKind;
  /** the node the sentence is about; absent on a bulk event */
  id?: string;
  /** the other node, for dependency events */
  to?: string;
  old?: string;
  new?: string;
  /** set when a day had too many events of one kind to list: how many there were */
  count?: number;
  /** one plain sentence, the same wherever the event is shown */
  text: string;
}

export interface ChangeDay {
  date: string;
  /** the build this one was compared with */
  since: string;
  /** set when the day's differences are partly nutgraph's own doing */
  note?: string;
  events: ChangeEvent[];
}

export interface Changelog {
  schema_version: string;
  generated_at: string;
  days: ChangeDay[];
}

interface SnapNode {
  sources?: Array<{ kind: string }>;
  id: string;
  type: string;
  name: string;
  status?: string;
  linkage?: string;
  url?: string;
}
interface SnapEdge {
  from: string;
  to: string;
  type: string;
  declared_range?: string;
  latest_at_build?: string;
  packages?: Array<{ name: string }>;
}
export interface Snapshot {
  date: string;
  schema_version?: string;
  nodes: SnapNode[];
  edges: SnapEdge[];
}

/** More events of one kind than this in a day is an import or a pipeline change, not news. */
export const BULK = 25;
const MAX_DAYS = 30;
const MAX_SNAPSHOTS = 120;

const NOT_PROJECTS = new Set(["spec", "nut", "mint_instance", "org"]);
const KIND_ORDER: ChangeKind[] = [
  "release",
  "project_added",
  "nut_added",
  "range_changed",
  "dependency_added",
  "dependency_removed",
  "status_changed",
  "mint_seen",
  "project_removed",
];

const kindName = (type: string): string => type.replace(/_/g, " ");

// Directories may know a pubkey before this pipeline ever reaches the mint.
function answered(n: SnapNode | undefined): boolean {
  return n?.type === "mint_instance" && n.sources?.some((s) => s.kind === "mint-probe") === true;
}

/**
 * Events between two builds. `knownMints` holds every mint id successfully probed in any
 * earlier build: mints drop in and out nightly as they go offline, so only a
 * first sighting is news.
 */
export function diffGraphs(prev: Snapshot, cur: Snapshot, knownMints: ReadonlySet<string> = new Set()): ChangeEvent[] {
  const before = new Map(prev.nodes.map((n) => [n.id, n]));
  const after = new Map(cur.nodes.map((n) => [n.id, n]));
  const name = (id: string): string => after.get(id)?.name ?? before.get(id)?.name ?? id;
  const events: ChangeEvent[] = [];

  for (const n of cur.nodes) {
    const was = before.get(n.id);
    if (n.type === "mint_instance") {
      if (answered(n) && !answered(was) && !knownMints.has(n.id) && /^mint:[0-9a-f]{64,66}$/.test(n.id)) {
        events.push({ kind: "mint_seen", id: n.id, text: `New mint: ${n.name}.` });
      }
    } else if (n.type === "nut") {
      if (!was) events.push({ kind: "nut_added", id: n.id, text: `${n.id} was added to the spec: ${n.name}.` });
    } else if (!NOT_PROJECTS.has(n.type)) {
      if (!was) {
        events.push({ kind: "project_added", id: n.id, text: `New ${kindName(n.type)}: ${n.name}.` });
      } else if (was.status !== n.status && n.status && was.status && n.status !== "unknown" && was.status !== "unknown") {
        events.push({
          kind: "status_changed",
          id: n.id,
          old: was.status,
          new: n.status,
          text: `${n.name} is now ${n.status} (was ${was.status}).`,
        });
      }
    }
  }
  // A project whose repo moved comes back under a new id on the same night. That
  // is the same project, so neither half is reported.
  const key = (n: SnapNode): string => n.name.trim().toLowerCase();
  const gone = prev.nodes.filter((n) => !after.has(n.id) && !NOT_PROJECTS.has(n.type));
  const goneNames = new Set(gone.map(key));
  const renamed = new Set(
    cur.nodes.filter((n) => !before.has(n.id) && !NOT_PROJECTS.has(n.type) && goneNames.has(key(n))).map(key),
  );
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.kind === "project_added" && renamed.has(key(after.get(e.id!)!))) events.splice(i, 1);
  }
  for (const n of gone) {
    if (!renamed.has(key(n))) events.push({ kind: "project_removed", id: n.id, text: `${n.name} is no longer listed.` });
  }

  const deps = (s: Snapshot): Map<string, SnapEdge> =>
    new Map(s.edges.filter((e) => e.type === "depends_on").map((e) => [`${e.from}\n${e.to}`, e]));
  const depsBefore = deps(prev);
  const depsAfter = deps(cur);
  // Missing edges are inconclusive when the source repository could not be read.
  // Older snapshots lack linkage, so keep comparing those as before.
  const unreadable = (n: SnapNode | undefined) =>
    n?.linkage === "repo_unavailable" || n?.linkage === "not_checked";

  // A library's newest release, as seen on the edges that point at it.
  const releases = (edges: Iterable<SnapEdge>): Map<string, string> => {
    const out = new Map<string, string>();
    for (const e of edges) {
      if (e.latest_at_build) out.set(`${e.to}\n${e.packages?.[0]?.name ?? ""}`, e.latest_at_build);
    }
    return out;
  };
  const releasedBefore = releases(depsBefore.values());
  // A library published under several package names reports one release, not one each.
  const reported = new Set<string>();
  for (const [key, version] of releases(depsAfter.values())) {
    const was = releasedBefore.get(key);
    const to = key.split("\n")[0]!;
    if (!was || was === version || reported.has(`${to}\n${version}`)) continue;
    const previous = parseVersion(was);
    const current = parseVersion(version);
    if (!previous || !current || compareVersions(current, previous) <= 0) continue;
    reported.add(`${to}\n${version}`);
    events.push({ kind: "release", id: to, old: was, new: version, text: `${name(to)} released ${version} (was ${was}).` });
  }

  for (const [key, e] of depsAfter) {
    const was = depsBefore.get(key);
    const range = e.declared_range ? ` at ${e.declared_range}` : "";
    if (!was) {
      // A new project's dependencies are part of it being new.
      if (!before.has(e.from) || !before.has(e.to) || unreadable(before.get(e.from))) continue;
      events.push({
        kind: "dependency_added",
        id: e.from,
        to: e.to,
        new: e.declared_range,
        text: `${name(e.from)} now depends on ${name(e.to)}${range}.`,
      });
    } else if (was.declared_range && e.declared_range && was.declared_range !== e.declared_range) {
      events.push({
        kind: "range_changed",
        id: e.from,
        to: e.to,
        old: was.declared_range,
        new: e.declared_range,
        text: `${name(e.from)} moved ${name(e.to)} from ${was.declared_range} to ${e.declared_range}.`,
      });
    }
  }
  for (const [key, e] of depsBefore) {
    if (depsAfter.has(key) || !after.has(e.from) || !after.has(e.to) || unreadable(after.get(e.from))) continue;
    events.push({
      kind: "dependency_removed",
      id: e.from,
      to: e.to,
      old: e.declared_range,
      text: `${name(e.from)} no longer depends on ${name(e.to)}.`,
    });
  }

  return collapseBulk(events, name);
}

const BULK_TEXT: Record<ChangeKind, (n: number) => string> = {
  project_added: (n) => `${n} projects were added`,
  project_removed: (n) => `${n} projects are no longer listed`,
  status_changed: (n) => `${n} projects changed status`,
  release: (n) => `${n} libraries have a new release`,
  range_changed: (n) => `${n} projects changed a dependency's version`,
  dependency_added: (n) => `${n} dependencies were found`,
  dependency_removed: (n) => `${n} dependencies were dropped`,
  mint_seen: (n) => `${n} new mints were found`,
  nut_added: (n) => `${n} NUTs were added`,
};

/** Order events for reading, and fold a kind that floods the day into one line. */
function collapseBulk(events: ChangeEvent[], name: (id: string) => string): ChangeEvent[] {
  const out: ChangeEvent[] = [];
  for (const kind of KIND_ORDER) {
    const group = events.filter((e) => e.kind === kind);
    if (group.length <= BULK) {
      out.push(...group.sort((a, b) => a.text.localeCompare(b.text)));
      continue;
    }
    const sample = [...new Set(group.map((e) => name(e.id!)))].slice(0, 3).join(", ");
    out.push({
      kind,
      count: group.length,
      text: `${BULK_TEXT[kind](group.length)}, including ${sample}. This many at once is usually a list import or a change in how nutgraph reads its sources.`,
    });
  }
  return out;
}

/** One day per build that differs from the build before it, newest first. */
export function buildChangelog(
  snapshots: Snapshot[],
  generatedAt: string,
  schemaVersion: string,
  earlierMints: ReadonlySet<string> = new Set(),
): Changelog {
  const ordered = [...snapshots].sort((a, b) => a.date.localeCompare(b.date));
  const knownMints = new Set(earlierMints);
  const days: ChangeDay[] = [];
  for (let i = 0; i < ordered.length; i++) {
    const cur = ordered[i]!;
    const prev = ordered[i - 1];
    if (prev) {
      const events = diffGraphs(prev, cur, knownMints);
      const reshaped = prev.schema_version !== cur.schema_version;
      if (events.length) {
        days.push({
          date: cur.date,
          since: prev.date,
          ...(reshaped
            ? { note: "nutgraph changed how it reads its sources on this day, so some of these are its own doing." }
            : {}),
          events,
        });
      }
    }
    for (const n of cur.nodes) if (answered(n)) knownMints.add(n.id);
  }
  return { schema_version: schemaVersion, generated_at: generatedAt, days: days.reverse().slice(0, MAX_DAYS) };
}

/** Keep full graphs only for the comparison window, and just mint ids from older builds. */
export async function loadSnapshots(dir = path("snapshots")) {
  const snapshots: Snapshot[] = [];
  const earlierMints = new Set<string>();
  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  } catch {
    return { snapshots, earlierMints };
  }
  for (const [i, f] of files.entries()) {
    try {
      const g = await readJson<Partial<Snapshot>>(join(dir, f));
      if (!Array.isArray(g.nodes) || !Array.isArray(g.edges)) continue;
      if (i < files.length - MAX_SNAPSHOTS) {
        for (const n of g.nodes) if (answered(n)) earlierMints.add(n.id);
        continue;
      }
      snapshots.push({ date: f.slice(0, 10), schema_version: g.schema_version, nodes: g.nodes, edges: g.edges });
    } catch {
      // A snapshot that does not parse is skipped; the days either side are compared directly.
    }
  }
  return { snapshots, earlierMints };
}

const xml = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);

/** An Atom feed with one entry per day of changes. */
export function renderFeed(log: Changelog, siteUrl: string): string {
  const entries = log.days.map((day) => {
    const n = day.events.reduce((total, event) => total + (event.count ?? 1), 0);
    const note = day.note ? `<p>${xml(day.note)}</p>` : "";
    const items = day.events.map((e) => `<li>${xml(e.text)}</li>`).join("");
    return `  <entry>
    <id>${siteUrl}changes.html#${day.date}</id>
    <title>${day.date}: ${n} change${n === 1 ? "" : "s"} in the Cashu ecosystem</title>
    <link href="${siteUrl}changes.html#${day.date}" />
    <updated>${day.date}T00:00:00Z</updated>
    <content type="html">${xml(`${note}<ul>${items}</ul>`)}</content>
  </entry>`;
  });
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>${siteUrl}feed.xml</id>
  <title>nutgraph: changes in the Cashu ecosystem</title>
  <subtitle>New projects, releases and dependency changes, from the nightly nutgraph build.</subtitle>
  <link href="${siteUrl}changes.html" />
  <link rel="self" href="${siteUrl}feed.xml" />
  <updated>${log.generated_at}</updated>
  <author><name>nutgraph</name></author>
${entries.join("\n")}
</feed>
`;
}
