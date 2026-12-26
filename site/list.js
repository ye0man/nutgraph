import { KINDS, PLATFORMS, ago, esc, showFreshness } from "./common.js";
import { compareVersions, parseVersion } from "./range.js";

const $ = (id) => document.getElementById(id);

const HIDE_AFTER_DAYS = 365;
const LISTED = ["wallet", "app", "mint_software", "mint_instance", "library", "core_lib", "binding", "tool"];
const LAG = {
  behind_major: "breaking release behind",
  behind_minor: "minor behind",
  behind_patch: "patch behind",
  up_to_date: "current line",
  ahead: "ahead",
  unknown: "",
};
/** Why a project stands alone, in a few words. */
const ALONE = {
  no_repo: "no public repo",
  no_cashu_dependency: "no Cashu dependency found",
  no_manifest: "nothing to read",
  not_checked: "not checked",
  repo_unavailable: "repo unavailable",
  own_implementation: "implements Cashu itself",
};

/** Columns: how to read a value for sorting, and which way a first click sorts. */
const COLUMNS = [
  { key: "name", label: "Project", value: (r) => r.node.name.toLowerCase(), first: 1 },
  { key: "kind", label: "Kind", value: (r) => KINDS[r.node.type], first: 1 },
  { key: "on", label: "Built on", value: (r) => r.parent?.name.toLowerCase() ?? "\uffff", first: 1 },
  { key: "lag", label: "Version", value: (r) => ({ behind_major: 0, behind_minor: 1, behind_patch: 1.5, up_to_date: 2, ahead: 3 })[r.lag] ?? 9, first: 1 },
  { key: "stars", label: "Stars", value: (r) => r.node.metrics?.stars ?? -1, first: -1, num: true },
  { key: "commit", label: "Last commit", value: (r) => Date.parse(r.node.metrics?.last_commit ?? "") || 0, first: -1 },
  { key: "rank", label: "Rank", value: (r) => r.node.scores?.rank ?? -1, first: -1, hidden: true },
];

let all;
const params = new URLSearchParams(location.search);
const state = {
  q: params.get("q") ?? "",
  kind: params.get("kind") ?? "",
  language: params.get("language") ?? "",
  platform: params.get("platform") ?? "",
  focus: params.has("focus"),
  inactive: params.has("inactive"),
  sort: params.get("sort") ?? "rank",
  dir: Number(params.get("dir")) || -1,
};

fetch("./graph.json")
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
    $("list").hidden = false;
  })
  .catch((err) => {
    $("boot").classList.add("error");
    $("boot").textContent = `Could not load the graph: ${err.message}. If you are running locally, run npm run build first.`;
  });

function isInactive(n) {
  if (n.type === "mint_instance") return false;
  if (n.status === "archived" || n.status === "unmaintained" || n.linkage === "repo_unavailable") return true;
  const last = Date.parse(n.metrics?.last_commit ?? "");
  return Number.isFinite(last) && (Date.now() - last) / 86400000 > HIDE_AFTER_DAYS;
}

function index(graph) {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const lead = new Map();
  for (const e of graph.edges) {
    if (e.type === "depends_on" && e.role === "primary") lead.set(e.from, e);
  }
  all = graph.nodes
    .filter((n) => LISTED.includes(n.type) && !n.retired)
    .map((n) => {
      const edge = lead.get(n.id);
      const parent = n.primary_parent && n.primary_parent !== "spec" ? byId.get(n.primary_parent) : undefined;
      return {
        node: n,
        version: n.type === "mint_instance" ? parseVersion(n.software_version) : null,
        parent,
        range: edge && edge.to === parent?.id ? edge.declared_range : undefined,
        lag: edge && edge.to === parent?.id ? edge.lag : undefined,
        inactive: isInactive(n),
        text: [n.name, n.description, n.id, ...(n.aliases ?? [])].join(" ").toLowerCase(),
      };
    });
}

function wire() {
  $("controls").addEventListener("submit", (ev) => ev.preventDefault());
  const bind = (id, key, read) =>
    $(id).addEventListener("input", (ev) => {
      state[key] = read(ev.target);
      render();
    });
  bind("q", "q", (t) => t.value);
  bind("kind", "kind", (t) => t.value);
  bind("language", "language", (t) => t.value);
  bind("platform", "platform", (t) => t.value);
  bind("focus", "focus", (t) => t.checked);
  bind("inactive", "inactive", (t) => t.checked);
  $("head").addEventListener("click", (ev) => {
    const key = ev.target.closest("button")?.dataset.sort;
    if (!key) return;
    const column = COLUMNS.find((c) => c.key === key);
    state.dir = state.sort === key ? -state.dir : column.first;
    state.sort = key;
    render();
    $("head").querySelector(`[data-sort="${key}"]`)?.focus();
  });
}

function render() {
  const q = state.q.trim().toLowerCase();
  const pool = all.filter((r) => state.inactive || !r.inactive);
  const kinds = LISTED.filter((k) => pool.some((r) => r.node.type === k));
  const languages = [...new Set(pool.map((r) => r.node.language).filter(Boolean))].sort();
  if (!kinds.includes(state.kind)) state.kind = "";
  if (!languages.includes(state.language)) state.language = "";
  const platforms = Object.keys(PLATFORMS).filter((p) => pool.some((r) => r.node.platforms?.includes(p)));
  if (!platforms.includes(state.platform)) state.platform = "";

  const shown = pool.filter(
    (r) =>
      (!state.kind || r.node.type === state.kind) &&
      (!state.language || r.node.language === state.language) &&
      (!state.platform || r.node.platforms?.includes(state.platform)) &&
      (!state.focus || (r.node.scores?.focus ?? 1) === 1) &&
      (!q || r.text.includes(q)),
  );
  const column = COLUMNS.find((c) => c.key === state.sort) ?? COLUMNS.at(-1);
  const rank = COLUMNS.at(-1).value;
  shown.sort((a, b) => {
    if (column.key === "lag") {
      // Dependency lag and mint software versions use different scales.
      const mintA = a.node.type === "mint_instance";
      const mintB = b.node.type === "mint_instance";
      if (mintA !== mintB) return mintA ? 1 : -1;
      if (mintA) {
        if (!a.version || !b.version) return Number(!!b.version) - Number(!!a.version) || rank(b) - rank(a);
        return compareVersions(a.version, b.version) * state.dir || rank(b) - rank(a);
      }
    }
    const x = column.value(a);
    const y = column.value(b);
    return (x < y ? -1 : x > y ? 1 : 0) * state.dir || rank(b) - rank(a);
  });

  const url = new URL(location.href);
  url.search = new URLSearchParams(
    Object.entries({
      q: state.q.trim(),
      kind: state.kind,
      language: state.language,
      platform: state.platform,
      focus: state.focus ? "1" : "",
      inactive: state.inactive ? "1" : "",
      sort: state.sort === "rank" ? "" : state.sort,
      dir: state.sort === "rank" ? "" : String(state.dir),
    }).filter(([, v]) => v),
  ).toString();
  history.replaceState(null, "", url);

  if ($("q").value !== state.q) $("q").value = state.q;
  $("focus").checked = state.focus;
  $("inactive").checked = state.inactive;
  const options = (list, current, any, label) =>
    `<option value="">${any}</option>` +
    list.map((v) => `<option value="${esc(v)}"${v === current ? " selected" : ""}>${esc(label(v))}</option>`).join("");
  $("kind").innerHTML = options(kinds, state.kind, "everything", (k) => KINDS[k]);
  $("language").innerHTML = options(languages, state.language, "any", (l) => l);
  $("platform").innerHTML = options(platforms, state.platform, "any", (p) => PLATFORMS[p]);
  $("platform").closest("label").hidden = !platforms.length;

  $("summary").textContent = `${shown.length} of ${pool.length}${state.inactive ? "" : " active"} projects and mints${state.sort === "rank" ? ", most popular and active first" : ""}.`;
  $("head").innerHTML = COLUMNS.filter((c) => !c.hidden)
    .map((c) => {
      const sorted = state.sort === c.key ? (state.dir > 0 ? "ascending" : "descending") : "none";
      return `<th scope="col" aria-sort="${sorted}"${c.num ? ' class="num"' : ""}><button type="button" data-sort="${c.key}">${c.label}</button></th>`;
    })
    .join("");
  $("rows").innerHTML = shown.length
    ? shown.map(row).join("")
    : `<tr><td colspan="6" class="empty">Nothing matches. Try including inactive projects or clearing a filter.</td></tr>`;
}

function row(r) {
  const n = r.node;
  const m = n.metrics ?? {};
  const runsOn = (n.platforms ?? []).map((p) => PLATFORMS[p] ?? p).join(", ");
  const facts = [n.language, runsOn, r.inactive ? (n.status === "archived" ? "archived" : "inactive") : ""].filter(Boolean).join(", ");
  const on = r.parent
    ? `<a href="./?node=${encodeURIComponent(r.parent.id)}">${esc(r.parent.name)}</a>${r.range ? `<small><code>${esc(r.range)}</code></small>` : ""}`
    : `<span class="alone">${ALONE[n.linkage] ?? (n.type === "mint_instance" ? "unknown software" : "the spec")}</span>`;
  const version = n.type === "mint_instance" ? esc(n.software_version ?? "") : r.lag ? `<span class="lag ${r.lag}">${LAG[r.lag]}</span>` : "";
  return `<tr${r.inactive ? ' class="inactive"' : ""}>
    <td><a href="./?node=${encodeURIComponent(n.id)}">${esc(n.name)}</a>${n.homepage ? ` <a class="out" href="${esc(n.homepage)}" target="_blank" rel="noopener" title="Open ${esc(n.name)}">try it</a>` : ""}${n.description ? `<small>${esc(n.description)}</small>` : ""}</td>
    <td>${KINDS[n.type]}${facts ? `<small>${esc(facts)}</small>` : ""}</td>
    <td>${on}</td>
    <td>${version}</td>
    <td class="num">${m.stars ?? ""}</td>
    <td>${m.last_commit ? ago(m.last_commit) : ""}</td>
  </tr>`;
}
