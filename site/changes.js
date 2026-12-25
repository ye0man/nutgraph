import { esc, showFreshness } from "./common.js";

const $ = (id) => document.getElementById(id);

/** Kinds of change, grouped the way a reader thinks of them. */
const GROUPS = {
  release: { label: "Releases", one: "Release", kinds: ["release"] },
  added: { label: "New", one: "New", kinds: ["project_added", "nut_added", "mint_seen"] },
  version: { label: "Version moves", one: "Version", kinds: ["range_changed"] },
  dependency: { label: "Dependencies", one: "Dependency", kinds: ["dependency_added", "dependency_removed"] },
  status: { label: "Status", one: "Status", kinds: ["status_changed"] },
  removed: { label: "Removed", one: "Removed", kinds: ["project_removed"] },
};
const groupOf = (kind) => Object.keys(GROUPS).find((g) => GROUPS[g].kinds.includes(kind));

let log;
const state = { group: null };

fetch("./data/changes.json")
  .then((r) => {
    if (!r.ok) throw new Error(`changes.json ${r.status}`);
    return r.json();
  })
  .then((data) => {
    log = data;
    showFreshness($("stats"), log.generated_at);
    render();
    $("boot").remove();
    $("changes").hidden = false;
    // The feed links to a day by its date.
    if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
  })
  .catch((err) => {
    $("boot").classList.add("error");
    $("boot").textContent = `Could not load changes: ${err.message}. If you are running locally, run npm run changes first.`;
  });

/** A folded line stands for many changes. */
const weight = (e) => e.count ?? 1;

function render() {
  const all = log.days.flatMap((d) => d.events);
  const tally = (g) => all.filter((e) => groupOf(e.kind) === g).reduce((n, e) => n + weight(e), 0);
  const present = Object.keys(GROUPS).filter((g) => tally(g));
  if (!present.includes(state.group)) state.group = null;

  $("summary").textContent = log.days.length
    ? `${log.days.length} of the recent nightly builds found something new. The latest is ${long(log.days[0].date)}.`
    : "Nothing has changed between the builds on record yet.";

  $("kinds").innerHTML = present
    .map(
      (g) =>
        `<button type="button" data-group="${g}" aria-pressed="${state.group === g}"><b>${tally(g)}</b><span>${GROUPS[g].label}</span></button>`,
    )
    .join("");
  for (const b of $("kinds").children) {
    b.addEventListener("click", () => {
      state.group = state.group === b.dataset.group ? null : b.dataset.group;
      render();
      $("kinds").querySelector(`[data-group="${b.dataset.group}"]`)?.focus();
    });
  }

  $("days").innerHTML = log.days
    .map((day) => ({ ...day, events: day.events.filter((e) => !state.group || groupOf(e.kind) === state.group) }))
    .filter((day) => day.events.length)
    .map(
      (day) => `<section id="${esc(day.date)}">
        <h2><a href="#${esc(day.date)}">${long(day.date)}</a></h2>
        ${day.note ? `<p class="aside">${esc(day.note)}</p>` : ""}
        <ul>${day.events.map(item).join("")}</ul>
      </section>`,
    )
    .join("");
}

function item(e) {
  const g = groupOf(e.kind);
  // A removed project has nowhere to link to; a folded line is about many.
  const linked = e.id && e.kind !== "project_removed";
  const text = linked ? `<a href="./?node=${encodeURIComponent(e.id)}">${esc(e.text)}</a>` : esc(e.text);
  return `<li class="${g}"><span class="tag">${GROUPS[g].one}</span><span>${text}</span></li>`;
}

function long(date) {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", {
    weekday: "long", day: "numeric", month: "long", timeZone: "UTC",
  });
}
