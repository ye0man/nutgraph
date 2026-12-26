import { acceptsVersion, isBreaking, parseVersion, rangeFloor } from "./range.js";
import { ago, esc, showFreshness } from "./common.js";

const $ = (id) => document.getElementById(id);

/** What a planned version means for one dependent. */
const OUTCOMES = {
  auto: { label: "Picks it up", help: "The declared range accepts this version, so the next fresh install gets it." },
  pre: { label: "On its pre-release", help: "Pinned to a pre-release of this version, so the code is already written for it. Moving to the final release is a one-line bump." },
  held: { label: "Held back", help: "The declared range excludes this version. Someone has to bump it." },
  replaced: { label: "On a replaced package", help: "Depends on a package name that no longer gets releases. It has to switch first." },
  unknown: { label: "Can't tell", help: "Pinned to a git ref, path or unversioned image, so there is no range to test." },
};

const LAG_LABEL = {
  behind_major: "breaking release behind",
  behind_minor: "minor behind",
  behind_patch: "patch behind",
  up_to_date: "current line",
  ahead: "ahead",
  unknown: "unknown",
};

let report;
const state = { library: null, version: "", inactive: false, outcome: null };

fetch("./data/impact.json")
  .then((r) => {
    if (!r.ok) throw new Error(`impact.json ${r.status}`);
    return r.json();
  })
  .then((data) => {
    report = data;
    start();
    $("boot").remove();
    $("impact").hidden = false;
  })
  .catch((err) => {
    $("boot").classList.add("error");
    $("boot").textContent = `Could not load release data: ${err.message}. If you are running locally, run npm run build first.`;
  });

function start() {
  showFreshness($("stats"), report.generated_at);
  $("library").innerHTML = report.libraries
    .map((l) => `<option value="${esc(l.id)}">${esc(l.name)} (${l.counts.direct})</option>`)
    .join("");

  const params = new URLSearchParams(location.search);
  const wanted = report.libraries.find((l) => l.id === params.get("lib"));
  choose(wanted ?? report.libraries[0], params.get("v"));

  $("controls").addEventListener("submit", (ev) => ev.preventDefault());
  $("library").addEventListener("change", (ev) =>
    choose(report.libraries.find((l) => l.id === ev.target.value)),
  );
  $("version").addEventListener("input", (ev) => {
    state.version = ev.target.value.trim();
    render();
  });
  $("inactive").addEventListener("change", (ev) => {
    state.inactive = ev.target.checked;
    render();
  });
}

function choose(library, version) {
  state.library = library;
  state.outcome = null;
  state.version = version || nextBreaking(latestOf(library));
  $("library").value = library.id;
  $("version").value = state.version;
  render();
}

const latestOf = (library) => library.packages.find((p) => p.latest && !p.superseded_by)?.latest;

/** The release worth worrying about: the next one allowed to break things. */
function nextBreaking(latest) {
  const v = parseVersion(latest);
  if (!v) return "";
  return v.major > 0 ? `${v.major + 1}.0.0` : `0.${v.minor + 1}.0`;
}

/** The release line a version belongs to: its major, or its minor while 0.x. */
const lineOf = (v) => (v.major > 0 ? [v.major, 0] : [0, v.minor]);

function outcomeFor(d, planned) {
  if (d.superseded_by) return "replaced";
  const accepts = acceptsVersion(d.range, state.version, d.registry);
  if (accepts === null) return "unknown";
  if (accepts) return "auto";
  const floor = rangeFloor(d.range, d.registry);
  const sameRelease = floor && planned &&
    floor.major === planned.major && floor.minor === planned.minor && floor.patch === planned.patch;
  return sameRelease && floor.pre.length ? "pre" : "held";
}

/** How far a held-back project has to travel: "2 majors behind". Empty if unknown or not behind. */
function distance(d) {
  const floor = d.superseded_by ? null : rangeFloor(d.range, d.registry);
  const planned = parseVersion(state.version);
  if (!floor || !planned) return { gap: Infinity, text: "" };
  const [major, minor] = lineOf(planned);
  const [fMajor, fMinor] = lineOf(floor);
  const gap = major !== fMajor ? major - fMajor : minor - fMinor;
  const unit = major !== fMajor || major > 0 ? "major" : "minor";
  if (gap <= 0) return { gap: 0, text: "" };
  return { gap, text: `${gap} ${unit}${gap > 1 ? "s" : ""} behind` };
}

function render() {
  const { library } = state;
  const url = new URL(location.href);
  url.search = new URLSearchParams({ lib: library.id, v: state.version }).toString();
  history.replaceState(null, "", url);

  const planned = parseVersion(state.version);
  const latest = latestOf(library);
  $("version").setAttribute("aria-invalid", String(!planned));
  const shown = library.dependents
    .filter((d) => state.inactive || d.active)
    .map((d) => ({ ...d, outcome: outcomeFor(d, planned), distance: distance(d) }));
  // Nearest first: the projects one bump away are the ones worth a nudge.
  const order = Object.keys(OUTCOMES);
  shown.sort(
    (a, b) =>
      Number(b.active) - Number(a.active) ||
      order.indexOf(a.outcome) - order.indexOf(b.outcome) ||
      a.distance.gap - b.distance.gap,
  );
  const tally = (k) => shown.filter((d) => d.outcome === k).length;

  const current = parseVersion(latest);
  const breaking = planned && current ? isBreaking(current, planned) : false;
  $("verdict").innerHTML = !planned
    ? `Enter a version such as ${esc(nextBreaking(latest) || "1.0.0")}.`
    : `<strong>${tally("auto")}</strong> of ${shown.length} ${state.inactive ? "" : "active "}direct dependents would pick up ` +
      `<strong>${esc(state.version)}</strong>${breaking && tally("auto") ? " even though it is a breaking release" : ""}. ` +
      (tally("pre") ? `<strong>${tally("pre")}</strong> already build against a pre-release of it. ` : "") +
      `<strong>${tally("held")}</strong> would stay behind until someone bumps them.` +
      (latest ? ` The current release is ${esc(latest)}.` : "");
  $("lines").innerHTML = versionLines(shown);

  const tiles = Object.entries(OUTCOMES).filter(([k]) => tally(k) || k === "auto" || k === "held");
  if (!tiles.some(([k]) => k === state.outcome)) state.outcome = null;
  $("tiles").innerHTML = tiles
    .map(
      ([k, o]) =>
        `<button type="button" data-outcome="${k}" aria-pressed="${state.outcome === k}" title="${esc(o.help)}">` +
        `<b>${tally(k)}</b><span>${o.label}</span></button>`,
    )
    .join("");
  for (const b of $("tiles").children) {
    b.addEventListener("click", () => {
      state.outcome = state.outcome === b.dataset.outcome ? null : b.dataset.outcome;
      render();
      $("tiles").querySelector(`[data-outcome="${b.dataset.outcome}"]`)?.focus();
    });
  }

  const rows = shown.filter((d) => !state.outcome || d.outcome === state.outcome);
  $("rows").innerHTML = rows.length
    ? rows.map(row).join("")
    : `<tr><td colspan="5" class="empty">${library.dependents.length ? "No projects match. Try including inactive ones." : "No direct dependents."}</td></tr>`;
  $("more").innerHTML = indirect(library) + forks(library);
}

/** How many dependents sit on each release line (major, or minor while 0.x). */
function versionLines(dependents) {
  const lines = new Map();
  for (const d of dependents) {
    const v = d.superseded_by ? null : rangeFloor(d.range, d.registry);
    if (!v) continue;
    const key = v.major > 0 ? `${v.major}.x` : `0.${v.minor}.x`;
    const line = lines.get(key) ?? { v, count: 0 };
    line.count++;
    lines.set(key, line);
  }
  if (lines.size < 2) return "";
  const sorted = [...lines].sort(([, a], [, b]) => b.v.major - a.v.major || b.v.minor - a.v.minor);
  return "Lines in use: " + sorted.map(([k, l]) => `<span>${k} <b>${l.count}</b></span>`).join(" ");
}

function row(d) {
  const floor = rangeFloor(d.range, d.registry);
  const scope = d.scope === "service" ? "runs it as a container" : d.scope === "dev" ? "dev or test only" : "";
  const detail = [d.type.replace("_", " "), d.stars ? `${d.stars} star${d.stars === 1 ? "" : "s"}` : "", scope].filter(Boolean).join(", ");
  const range = !floor && d.range.startsWith("git:") ? d.range.replace("git:", "git ") : d.range;
  return `<tr${d.active ? "" : ' class="inactive"'}>
    <td><a href="./?node=${encodeURIComponent(d.id)}">${esc(d.name)}</a><small>${esc(detail)}</small></td>
    <td><span class="outcome ${d.outcome}">${OUTCOMES[d.outcome].label}</span>${d.outcome === "held" && d.distance.text ? `<small>${d.distance.text}</small>` : ""}</td>
    <td>${d.manifest_url ? `<a href="${esc(d.manifest_url)}" target="_blank" rel="noopener"><code>${esc(range)}</code></a>` : `<code>${esc(range)}</code>`}<small>${esc(d.package)}${d.resolved ? `, ships ${esc(d.resolved)}` : ""}</small></td>
    <td><span class="lag ${d.lag}">${LAG_LABEL[d.lag]}</span>${d.superseded_by ? `<small>now ${esc(d.superseded_by)} ${esc(d.latest ?? "")}</small>` : ""}</td>
    <td>${d.last_commit ? ago(d.last_commit) : "unknown"}</td>
  </tr>`;
}

function indirect(library) {
  const list = library.indirect.filter((d) => state.inactive || d.active);
  if (!list.length) return "";
  const groups = new Map();
  for (const d of list) {
    const key = d.via.at(-1);
    groups.set(key, [...(groups.get(key) ?? []), d]);
  }
  return `<h2>Reached through another project (${list.length})</h2>
    <p>These don't depend on ${esc(library.name)} directly. They get a release once the project in between adopts it.</p>
    <ul class="paths">${[...groups]
      .sort((a, b) => b[1].length - a[1].length)
      .map(([via, ds]) => `<li><b>via ${esc(via)}</b> ${ds.map(link).join(", ")}</li>`)
      .join("")}</ul>`;
}

function forks(library) {
  const list = library.forks.filter((d) => state.inactive || d.active);
  if (!list.length) return "";
  return `<h2>Forks and copied codebases (${list.length})</h2>
    <p>These carry their own copy of the code, so fixes have to be merged in by hand.</p>
    <p>${list.map((d) => link(d) + (d.version ? ` <small>at ${esc(d.version)}</small>` : "")).join(", ")}</p>`;
}

const link = (d) => `<a href="./?node=${encodeURIComponent(d.id)}">${esc(d.name)}</a>`;
