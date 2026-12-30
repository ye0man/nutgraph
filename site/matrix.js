import { KINDS, esc, showFreshness, webUrl } from "./common.js";
import { link, load, retry } from "./host.js";

const $ = (id) => document.getElementById(id);

/** Software that implements the protocol itself; apps only use it through one of these. */
const SOFTWARE = ["wallet", "library", "core_lib", "binding", "mint_software", "app", "tool"];
const SORTS = { rank: "Most popular", count: "Most NUTs", name: "Name" };
const SOURCES = {
  spec: "credited in the spec",
  "repo-declared": "declared in its repo",
  "mint-probe": "reported by the mint",
  "mint-directory": "reported by a directory",
};

let nuts, rows;
const params = new URLSearchParams(location.search);
const state = {
  view: params.get("view") === "mints" ? "mints" : "software",
  kind: params.get("kind") ?? "",
  sort: params.get("sort") ?? "rank",
};

load.graph()
  .then((r) => {
    if (!r.ok) throw new Error(`graph.json ${r.status}`);
    return r.json();
  })
  .then((graph) => {
    showFreshness($("stats"), graph.generated_at);
    index(graph);
    wire();
    render();
    $("boot").remove();
    $("matrix").hidden = false;
  })
  .catch((err) => {
    $("boot").classList.add("error");
    $("boot").textContent = `Could not load the graph: ${err.message}. ${retry("build")}`;
  });

function index(graph) {
  nuts = graph.nodes.filter((n) => n.type === "nut").sort((a, b) => a.id.localeCompare(b.id));
  const mints = new Set(graph.nodes.filter((n) => n.type === "mint_instance").map((n) => n.id));
  const claims = new Map();
  for (const e of graph.edges) {
    if (e.type !== "implements") continue;
    const source = mints.has(e.from) ? e.sources?.find((s) => s.kind === "mint-probe") : e.sources?.[0];
    if (mints.has(e.from) && !source) continue;
    if (!claims.has(e.from)) claims.set(e.from, new Map());
    claims.get(e.from).set(e.to, { source, scope: e.scope });
  }
  rows = graph.nodes
    .filter((n) => claims.has(n.id) && !n.retired)
    .map((n) => ({ node: n, claims: claims.get(n.id), mint: n.type === "mint_instance" }));
}

function wire() {
  for (const b of document.querySelectorAll("[data-view]")) {
    b.addEventListener("click", () => {
      state.view = b.dataset.view;
      state.kind = "";
      if (!(state.sort in SORTS) && !nuts.some((n) => n.id === state.sort)) state.sort = "rank";
      render();
    });
  }
  $("controls").addEventListener("submit", (ev) => ev.preventDefault());
  $("kind").addEventListener("change", (ev) => {
    state.kind = ev.target.value;
    render();
  });
  $("sort").addEventListener("change", (ev) => {
    state.sort = ev.target.value;
    render();
  });
  $("grid").addEventListener("click", (ev) => {
    const th = ev.target.closest("th[data-nut]");
    if (!th) return;
    state.sort = state.sort === th.dataset.nut ? "rank" : th.dataset.nut;
    render();
  });
}

function render() {
  const mints = state.view === "mints";
  const inView = rows.filter((r) => r.mint === mints);
  const kinds = mints
    ? [...new Set(inView.map((r) => r.node.software).filter(Boolean))].sort()
    : SOFTWARE.filter((k) => inView.some((r) => r.node.type === k));
  if (!kinds.includes(state.kind)) state.kind = "";
  const kindOf = (r) => (mints ? r.node.software : r.node.type);
  const shown = inView.filter((r) => !state.kind || kindOf(r) === state.kind);

  const url = new URL(location.href);
  url.search = new URLSearchParams(
    Object.entries({ view: mints ? "mints" : "", kind: state.kind, sort: state.sort === "rank" ? "" : state.sort }).filter(([, v]) => v),
  ).toString();
  history.replaceState(null, "", url);

  for (const b of document.querySelectorAll("[data-view]")) b.setAttribute("aria-pressed", String(b.dataset.view === state.view));
  $("kind").innerHTML =
    `<option value="">${mints ? "all implementations" : "all kinds"}</option>` +
    kinds.map((k) => `<option value="${esc(k)}"${k === state.kind ? " selected" : ""}>${esc(mints ? k : KINDS[k])}</option>`).join("");
  $("sort").innerHTML =
    Object.entries(SORTS).map(([k, l]) => `<option value="${k}"${k === state.sort ? " selected" : ""}>${l}</option>`).join("") +
    nuts.map((n) => `<option value="${esc(n.id)}"${n.id === state.sort ? " selected" : ""}>Has ${esc(n.id)}</option>`).join("");

  const rank = (r) => (mints ? (r.node.metrics?.recommenders ?? 0) : (r.node.scores?.rank ?? 0));
  const by = {
    rank: (a, b) => rank(b) - rank(a) || b.claims.size - a.claims.size,
    count: (a, b) => b.claims.size - a.claims.size || rank(b) - rank(a),
    name: (a, b) => a.node.name.localeCompare(b.node.name),
  };
  const nutSort = (a, b) => Number(b.claims.has(state.sort)) - Number(a.claims.has(state.sort)) || by.rank(a, b);
  shown.sort(by[state.sort] ?? nutSort);

  $("summary").textContent = mints
    ? `${shown.length} live mints and the NUTs each one advertises in its own /v1/info.`
    : `${shown.length} wallets, libraries and mint implementations with at least one NUT to their name. Most of this comes from the spec's list of implementations, so it undercounts.`;

  const legacy = (n) => (n.tags ?? []).includes("legacy");
  const head = nuts
    .map(
      (n) =>
        `<th scope="col" data-nut="${esc(n.id)}" class="${legacy(n) ? "legacy" : mandatory(n) ? "mandatory" : ""}" aria-sort="${state.sort === n.id ? "descending" : "none"}" title="${esc(n.name)}. Click to bring projects with it to the top."><button type="button">${esc(n.id.slice(4))}</button></th>`,
    )
    .join("");
  const totals = nuts.map((n) => `<td>${shown.filter((r) => r.claims.has(n.id)).length || ""}</td>`).join("");
  $("grid").innerHTML = `<thead><tr><th scope="col" class="name">${mints ? "Mint" : "Project"}</th><th scope="col" class="n">NUTs</th>${head}</tr></thead>
    <tbody>${shown.map((r) => line(r, mints)).join("") || `<tr><td class="empty" colspan="${nuts.length + 2}">Nothing to show.</td></tr>`}</tbody>
    <tfoot><tr><th scope="row" class="name">${mints ? "Mints" : "Projects"} with it</th><td class="n"></td>${totals}</tr></tfoot>`;
}

const mandatory = (nut) => (nut.tags ?? []).includes("mandatory");

function line(r, mints) {
  const n = r.node;
  const detail = mints ? [n.software, n.software_version].filter(Boolean).join(" ") : KINDS[n.type];
  const cells = nuts
    .map((nut) => {
      const e = r.claims.get(nut.id);
      // Nobody lists the mandatory NUTs: an implementation that lacked one would not work at all.
      if (!e && mandatory(nut)) {
        return `<td class="implied" title="${esc(nut.id)} is mandatory: every implementation has to support it"><i></i><span class="sr">mandatory, not listed separately</span></td>`;
      }
      if (!e) return `<td><span class="sr">not claimed</span></td>`;
      const src = e.source ?? {};
      // Older snapshots stored the probe endpoint in ref alone.
      const url = src.url ?? (src.kind === "mint-probe" ? src.ref : undefined);
      const roles = (e.scope ?? []).join(" and ");
      const label = `${nut.id}${roles ? ` as ${roles}` : ""}, ${SOURCES[src.kind] ?? src.kind ?? "claimed"}`;
      const mark = `<i class="${esc(src.kind ?? "")}"></i><span class="sr">${esc(label)}</span>`;
      return `<td class="yes" title="${esc(label)}">${webUrl(url) ? `<a href="${esc(url)}" target="_blank" rel="noopener">${mark}</a>` : mark}</td>`;
    })
    .join("");
  return `<tr><th scope="row" class="name"><a href="${link.map(n.id)}">${esc(n.name)}</a><small>${esc(detail ?? "")}</small></th><td class="n">${r.claims.size}</td>${cells}</tr>`;
}
