import { KINDS, PLATFORMS, ago, esc, showFreshness, webUrl } from "./common.js";
import { BADGE_LEADS, BUILT, PROJECT_ADDRESS, file, link, load, pageTitle, retry } from "./host.js";

const $ = (id) => document.getElementById(id);
/** Badges and the links they carry always use the published address, whichever site shows this page. */
const SITE = "https://ye0man.github.io/nutgraph/";
const REPO = "https://github.com/ye0man/nutgraph";

const LAG = {
  behind_major: ["a breaking release behind", "behind"],
  behind_minor: ["a minor release behind", ""],
  behind_patch: ["a patch release behind", ""],
  up_to_date: ["on the current release line", "current"],
  ahead: ["ahead of the current release", "current"],
  unknown: ["version unknown", "unknown"],
};
/** Why a project stands where it does, and what would change that. */
const PLACE = {
  dependency: ["It depends on another project in the graph.", ""],
  fork: ["It is a fork, or carries a copy of another project's code.", ""],
  own_implementation: ["It implements Cashu itself, so it connects straight to the spec.", ""],
  no_cashu_dependency: [
    "Its dependency manifests were read and none names a Cashu package nutgraph knows.",
    "If it uses a Cashu library under a name nutgraph does not recognise, map the package in ontology/packages.yaml.",
  ],
  no_manifest: ["Its repo has nothing to read dependencies from.", "If it depends on a Cashu project in a way no manifest shows, add an edge in overrides/edges.yaml."],
  no_repo: ["awesome-cashu lists it by website only, so there is no code to read.", "Add its repo to the awesome-cashu entry, labelled [GitHub]."],
  repo_unavailable: ["Its listed repo is deleted, private or empty.", "Fix or remove the awesome-cashu entry."],
  not_checked: ["Its code host could not be read.", `This usually clears on the next ${BUILT.adjective} build.`],
};
const SOURCES = { spec: "the spec's list of implementations", "repo-declared": "its own nut-support.yaml", "mint-probe": "its /v1/info" };

const id = new URLSearchParams(location.search).get("id") ?? "";

load.graph()
  .then((r) => {
    if (!r.ok) throw new Error(`graph.json ${r.status}`);
    return r.json();
  })
  .then((graph) => {
    showFreshness($("stats"), graph.generated_at);
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    const node = byId.get(id.toLowerCase()) ?? graph.nodes.find((n) => (n.aliases ?? []).some((a) => a.toLowerCase() === id.toLowerCase()));
    $("project").innerHTML = node ? page(node, graph, byId) : missing();
    if (node) document.title = pageTitle(node.name);
    for (const b of document.querySelectorAll("[data-copy]")) {
      b.addEventListener("click", async () => {
        await navigator.clipboard?.writeText(b.dataset.copy);
        b.textContent = "Copied";
      });
    }
    $("boot").remove();
    $("project").hidden = false;
  })
  .catch((err) => {
    $("boot").classList.add("error");
    $("boot").textContent = `Could not load the graph: ${err.message}. ${retry("build")}`;
  });

function missing() {
  return `<h1>No such project</h1>
    <p>${id ? `nutgraph has nothing under <code>${esc(id)}</code>.` : `This page needs a project: <code>${PROJECT_ADDRESS}</code>.`}
    Find it in the <a href="${link.list()}">list</a>, or add it to <a href="https://github.com/cashubtc/awesome-cashu">awesome-cashu</a>.</p>`;
}

const toProject = (n) => `<a href="${link.project(n.id)}">${esc(n.name)}</a>`;
const out = (url, text) => `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(text)}</a>`;
/** Same rule as the badge builder (src/build/badges.ts): one path segment per id segment. */
const badgePath = (nodeId) =>
  nodeId.toLowerCase().split("/").map((p) => p.replace(/[^a-z0-9._-]+/g, "-").replace(/^\.+/, "") || "-").join("/");

function page(n, graph, byId) {
  const m = n.metrics ?? {};
  const from = graph.edges.filter((e) => e.from === n.id);
  const to = graph.edges.filter((e) => e.to === n.id);
  const uses = from.filter((e) => e.type === "depends_on").sort((a, b) => Number(b.role === "primary") - Number(a.role === "primary"));
  const usedBy = to.filter((e) => e.type === "depends_on");
  const nuts = from.filter((e) => e.type === "implements").sort((a, b) => a.to.localeCompare(b.to));
  const parts = [];

  const facts = [
    KINDS[n.type],
    n.language,
    (n.platforms ?? []).map((p) => PLATFORMS[p] ?? p).join(", "),
    ["archived", "unmaintained"].includes(n.status) ? n.status : "",
    m.stars !== undefined ? `${m.stars} stars` : "",
    m.last_commit ? `last commit ${ago(m.last_commit)}` : "",
  ].filter(Boolean);
  parts.push(`<h1>${esc(n.name)}</h1><p class="facts">${facts.map(esc).join(" · ")}</p>`);
  if (n.description) parts.push(`<p>${esc(n.description)}</p>`);
  const links = [
    webUrl(n.homepage) && n.homepage !== n.url ? out(n.homepage, "Try it") : "",
    webUrl(n.url) ? out(n.url, n.url.replace(/^https?:\/\//, "")) : "",
    `<a href="${link.map(n.id)}">On the map</a>`,
  ].filter(Boolean);
  parts.push(`<p class="links">${links.join("")}</p>`);

  // --- what it is built on
  if (uses.length) {
    const behind = uses.filter((e) => e.lag === "behind_major").length;
    const unknown = uses.filter((e) => !e.lag || e.lag === "unknown").length;
    const summary = behind
      ? `${behind} of ${uses.length} dependencies ${behind === 1 ? "is" : "are"} a breaking release behind.`
      : unknown ? "" : "Nothing it depends on is a breaking release behind.";
    const uncertainty = unknown ? `Version standing is unknown for ${unknown} of ${uses.length} dependencies.` : "";
    parts.push(
      `<h2>Built on</h2>`,
      `<p>${[summary, uncertainty].filter(Boolean).join(" ")}</p>`,
      `<table><thead><tr><th>Library</th><th>Declares</th><th>Ships</th><th>Newest</th><th>Standing</th></tr></thead><tbody>${uses
        .map((e) => {
          const lib = byId.get(e.to);
          const lead = e.packages?.[0] ?? {};
          let [words, ink] = LAG[e.lag] ?? LAG.unknown;
          if (lead.superseded_by) [words, ink] = ["package replaced", "behind"];
          else if (e.lag === "up_to_date" && e.accepts_latest === false) [words, ink] = ["excludes latest", ""];
          else if (e.lag === "up_to_date" && e.resolved_version) words = "on the current release";
          const manifest = webUrl(e.sources?.[0]?.url);
          const range = `<code>${esc(e.declared_range ?? "")}</code>`;
          return `<tr><td>${toProject(lib)}${lead.scope && lead.scope !== "runtime" ? `<small>${lead.scope === "dev" ? "dev or test only" : "runs it as a container"}</small>` : ""}</td>
            <td>${manifest ? `<a href="${esc(manifest)}" target="_blank" rel="noopener">${range}</a>` : range}</td>
            <td><code>${esc(e.resolved_version ?? "")}</code></td>
            <td><code>${esc(e.latest_at_build ?? "")}</code></td>
            <td class="${ink}">${words}</td></tr>`;
        })
        .join("")}</tbody></table>`,
    );
  }

  // --- where it sits, and why
  const [why, fix] = PLACE[n.linkage] ?? [];
  if (why) parts.push(`<h2>Why it is placed where it is</h2><p>${esc(why)}${fix ? ` ${esc(fix)}` : ""}</p>`);

  // --- NUTs
  if (nuts.length) {
    parts.push(
      `<h2>Credited with ${nuts.length} NUT${nuts.length > 1 ? "s" : ""}</h2>`,
      `<ul class="plain">${nuts
        .map((e) => {
          const src = e.sources?.[0] ?? {};
          const where = SOURCES[src.kind] ?? src.kind ?? "";
          return `<li><span>${esc(e.to)}${e.scope?.length ? ` as ${esc(e.scope.join(" and "))}` : ""}</span><span>${webUrl(src.url) ? out(src.url, where) : esc(where)}</span></li>`;
        })
        .join("")}</ul>`,
    );
  } else if (!["mint_instance", "nut", "spec", "org"].includes(n.type)) {
    parts.push(
      `<h2>No NUTs credited</h2>`,
      `<p>nutgraph only knows what the spec's implementation list says, and it does not list this project. To state which NUTs it implements, add a <a href="${REPO}#declare-your-projects-nut-support"><code>nut-support.yaml</code></a> to its repo.</p>`,
    );
  }

  // --- who relies on it
  if (usedBy.length) {
    parts.push(
      `<h2>${usedBy.length} project${usedBy.length > 1 ? "s" : ""} built on it</h2>`,
      `<p><a href="${link.impact(n.id)}">See who a release would reach</a></p>`,
    );
  }

  // --- badge
  if (uses.length && n.type !== "mint_instance") {
    const primary = byId.get(uses[0].to);
    const src = `${SITE}badge/${badgePath(n.id)}.svg`;
    const md = `[![${primary.name} status](${src})](${SITE}project.html?id=${encodeURIComponent(n.id)})`;
    parts.push(
      `<h2>Badge</h2>`,
      `<p><img src="${file(`badge/${badgePath(n.id)}.svg`)}" alt="${esc(primary.name)} status badge" height="20" /></p>`,
      `<p>For the README. It is regenerated ${BUILT.often} and links back ${BADGE_LEADS}.</p>`,
      `<pre><code>${esc(md)}</code></pre><p><button type="button" data-copy="${esc(md)}">Copy Markdown</button></p>`,
    );
  }

  // --- corrections
  parts.push(
    `<h2>Something wrong?</h2>`,
    `<p>Dependencies, versions and activity are read from the repo ${BUILT.often} and cannot be edited. Type, identity, where to try it and NUT support can: <a href="${REPO}/blob/main/CONTRIBUTING.md">where each kind of fact lives</a>. Or <a href="${REPO}/issues/new?template=data-correction.yml&subject=${encodeURIComponent(SITE + "project.html?id=" + n.id)}">report a correction</a>.</p>`,
  );
  return parts.join("");
}
