import * as d3 from "https://cdn.jsdelivr.net/npm/d3@7/+esm";
import { KINDS, PLATFORMS, ago, esc, liveMintCount, showFreshness } from "./common.js";
import { rosette, seal } from "./guilloche.js";

/** Kinds drawn on the rim, in key order. The key doubles as a filter. */
const RIM_KINDS = ["wallet", "app", "mint_instance", "mint_software", "library", "binding", "tool"];

/** Why a project has no place on the map. */
const UNPLACED = {
  no_repo: ["No public repo listed", "Listed by website only, so there is no code to read. Adding a repo to awesome-cashu would place these."],
  no_cashu_dependency: ["No Cashu dependency found", "We read the dependency manifests and none names a Cashu package we know. They may talk to a mint over HTTP, or only be Cashu-adjacent."],
  no_manifest: ["Nothing to read dependencies from", "Usually docs, scripts, hardware or a plain web page."],
  not_checked: ["Not checked", "On a code host we cannot read yet, or the last read failed."],
};

const LAG = {
  behind_major: "a breaking release behind",
  behind_minor: "a minor release behind",
  up_to_date: "on the current release",
  ahead: "ahead of the current release",
  unknown: "version unknown",
};

const HIDE_AFTER_DAYS = 365;
const RIM = 720;
const NUT_RADIUS = { mandatory: 122, optional: 168 };
const FRAME = 212;

const $ = (id) => document.getElementById(id);
const svg = d3.select("#stage");
const state = { root: null, selected: null, hover: null, hidden: new Set(), until: null };
let graph, byId, visible, edgesOf, unplaced;
/** hub id -> what is built on it, over the whole graph */
let family;
/** what the current view draws, and the radius its names start at */
let shown, kids, rim;
let world, hub, lines, relations, things, zoom;

/**
 * `?card` draws the map as a picture for link previews: no controls, always
 * dark, with the name and the numbers beside it. The nightly job photographs
 * this at 1200x630 as og.png.
 */
const CARD = new URLSearchParams(location.search).has("card");
if (CARD) {
  document.documentElement.dataset.theme = "dark";
  document.body.classList.add("card");
}

function drawCard(g) {
  const count = (type) => g.nodes.filter((n) => n.type === type).length;
  const projects = g.nodes.filter((n) => !["spec", "nut", "mint_instance", "org"].includes(n.type)).length;
  const el = document.createElement("div");
  el.id = "cardmark";
  el.innerHTML =
    `<b>nutgraph</b><p>The Cashu ecosystem, drawn by who depends on whom.</p>` +
    `<dl><div><dt>${projects}</dt><dd>projects</dd></div><div><dt>${liveMintCount(g.nodes)}</dt><dd>live mints</dd></div><div><dt>${count("nut")}</dt><dd>NUTs</dd></div></dl>`;
  document.body.append(el);
  // Tells the photographer the picture is ready.
  document.body.dataset.ready = "true";
}

fetch("./graph.json")
  .then((r) => {
    if (!r.ok) throw new Error(`graph.json ${r.status}`);
    return r.json();
  })
  .then(async (g) => {
    graph = g;
    index();
    await document.fonts.ready;
    state.root = byId.get("spec");
    setup();
    state.root = null;
    buildKey();
    wireSearch();
    const total = [...family.values()].flat().length + unplaced.length;
    showFreshness($("stats"), g.generated_at, `${total} active projects and mints, `);
    if (CARD) drawCard(g);
    else wireTime();
    $("boot").remove();
    openFromUrl(false);
    addEventListener("popstate", () => openFromUrl(true));
    new ResizeObserver(() => state.selected || svg.call(zoom.transform, fit())).observe(svg.node());
  })
  .catch((err) => {
    $("boot").className = "error";
    $("boot").textContent = `Could not load the graph: ${err.message}. If you are running locally, run npm run build first.`;
  });

// ---- data --------------------------------------------------------------------

function isHidden(n) {
  if (n.retired || n.type === "org" || n.linkage === "repo_unavailable") return true;
  if (["spec", "nut", "core_lib", "binding"].includes(n.type)) return false;
  if (n.status === "archived" || n.status === "unmaintained") return true;
  const last = Date.parse(n.metrics?.last_commit ?? "");
  return (Date.now() - last) / 86400000 > HIDE_AFTER_DAYS;
}

function index() {
  byId = new Map(graph.nodes.map((n) => [n.id, n]));
  visible = new Set(graph.nodes.filter((n) => !isHidden(n)).map((n) => n.id));
  edgesOf = new Map(graph.nodes.map((n) => [n.id, []]));
  for (const e of graph.edges) {
    edgesOf.get(e.from)?.push(e);
    edgesOf.get(e.to)?.push(e);
  }
  family = new Map();
  unplaced = [];
  for (const n of graph.nodes) {
    if (!visible.has(n.id) || n.type === "spec" || n.type === "nut") continue;
    let p = n.primary_parent; // climb past inactive ancestors
    while (p && !visible.has(p)) p = byId.get(p)?.primary_parent;
    n._home = p ?? "spec";
    if (n._home === "spec" && n.linkage in UNPLACED) unplaced.push(n);
    else family.set(n._home, [...(family.get(n._home) ?? []), n]);
  }
}

/** A hub has things built on it, so it can be stepped into. */
const isHub = (n) => family.has(n.id);

/**
 * Decide what is drawn when `root` is at the centre. The whole map is the spec
 * with every family around it. A branch is one hub with its own family, plus the
 * projects that depend on it but live elsewhere on the whole map.
 */
function stage(root) {
  for (const n of graph.nodes) n._parent = n._radius = n._edge = undefined;
  kids = new Map();
  shown = [];
  const add = (n, parent) => {
    n._parent = parent.id;
    n._edge = edgesOf
      .get(n.id)
      .find((e) => e.from === n.id && e.to === parent.id && e.type !== "implements");
    n._ink = inkOf(n);
    kids.set(parent.id, [...(kids.get(parent.id) ?? []), n]);
    shown.push(n);
  };
  const addFamily = (parent) => {
    for (const n of family.get(parent.id) ?? []) {
      add(n, parent);
      addFamily(n);
    }
  };
  addFamily(root);
  if (root.type !== "spec") {
    const ancestors = new Set(lineage(root).map((n) => n.id));
    const here = new Set(shown.map((n) => n.id));
    for (const e of edgesOf.get(root.id)) {
      const n = byId.get(e.from);
      if (e.type !== "depends_on" || e.to !== root.id) continue;
      if (visible.has(n.id) && !here.has(n.id) && !ancestors.has(n.id)) add(n, root);
    }
  }
  for (const n of shown) n._leaf = !kids.has(n.id);
}

/** From the outermost hub down to `n` itself, leaving out the spec. */
function lineage(n) {
  const path = [];
  for (let at = n; at && at.type !== "spec"; at = byId.get(at._home)) path.unshift(at);
  return path;
}

/** Line colour answers one question: can this project take the current release? */
function inkOf(n) {
  if (n.type === "mint_instance") return "mint";
  if (n._edge?.type !== "depends_on") return "plain";
  if (n._edge.lag === "behind_major") return "behind";
  return n._edge.lag === "unknown" ? "unknown" : "current";
}

const isWhole = () => state.root.type === "spec";
const rankOf = (n) => n.scores?.rank ?? (n.type === "mint_instance" ? 0.3 : 0.1);
const labelSize = (n) => (isWhole() ? 12 + 14 * rankOf(n) ** 2 : 14 + 8 * rankOf(n) ** 2);
const dependents = (n) =>
  edgesOf.get(n.id).filter((e) => e.to === n.id && ["depends_on", "runs"].includes(e.type)).length;
const INK_ORDER = { plain: 0, current: 1, unknown: 2, behind: 3, mint: 4 };

/**
 * Every project without children gets its own slot on the rim, sized to its
 * label, so names never collide. Siblings are ordered by ink, which turns "how
 * many are behind" into an arc you can see.
 */
function layout() {
  const whole = isWhole();
  // Core libraries ring the spec; anything else with dependents sits further out.
  const reach = (n, depth) => {
    if (whole) return n.type === "core_lib" ? 0.48 : depth < 3 ? 0.735 : 0.85;
    return depth === 1 ? 0.6 : 0.8;
  };
  const weigh = (n, depth) => {
    const below = kids.get(n.id);
    if (!below) return (n._weight = labelSize(n) * (whole ? 1.18 : 1.3));
    n._reach = reach(n, depth);
    const children = below.reduce((s, k) => s + weigh(k, depth + 1), 14);
    // Room for its own rosette and name, measured where it sits rather than at the rim.
    return (n._weight = Math.max(children, (2 * rosetteRadius(n) + 36) / n._reach));
  };
  const order = (a, b) =>
    Number(kids.has(b.id)) - Number(kids.has(a.id)) ||
    INK_ORDER[a._ink] - INK_ORDER[b._ink] ||
    rankOf(b) - rankOf(a);

  const first = kids.get(state.root.id) ?? [];
  for (const n of first) weigh(n, 1);
  let ring = [...first].sort(order);
  if (whole) {
    // Independent implementations sit between the big families and keep them apart.
    const cores = ring.filter((n) => n.type === "core_lib").sort((a, b) => b._weight - a._weight);
    const rest = ring.filter((n) => n.type !== "core_lib");
    const share = Math.ceil(rest.length / cores.length);
    ring = cores.flatMap((c, i) => [c, ...rest.slice(i * share, (i + 1) * share)]);
  }

  const gap = whole ? 9 : 4;
  const total = ring.reduce((s, n) => s + n._weight + gap, 0);
  // A branch is only as large as its names need, so they fill the screen.
  rim = whole ? RIM : Math.max(300, total / (2 * Math.PI));
  const turn = (w) => (w / total) * 2 * Math.PI;
  const place = (n, start) => {
    const below = kids.get(n.id);
    n._angle = start + turn(n._weight) / 2;
    n._radius = rim * (below ? n._reach : 1);
    const spare = below ? n._weight - below.reduce((s, k) => s + k._weight, 0) : 0;
    let from = start + turn(spare / 2);
    for (const k of (below ?? []).sort(order)) {
      place(k, from);
      from += turn(k._weight);
    }
  };
  // Start so that the first family opens across the top.
  let from = -Math.PI / 2 - turn(ring[0]?._weight ?? 0) / 2;
  for (const n of ring) {
    place(n, from);
    from += turn(n._weight + gap);
  }
  Object.assign(state.root, { _angle: 0, _radius: 0 });

  if (!whole) return;
  for (const [name, radius] of Object.entries(NUT_RADIUS)) {
    const nuts = graph.nodes
      .filter((n) => n.type === "nut" && n.tags.includes("mandatory") === (name === "mandatory"))
      .sort((a, b) => a.id.localeCompare(b.id));
    nuts.forEach((n, i) => {
      n._angle = -Math.PI / 2 + (2 * Math.PI * i) / nuts.length;
      n._radius = radius;
    });
  }
}

const xy = (angle, radius) => [Math.cos(angle) * radius, Math.sin(angle) * radius];
const at = (n) => xy(n._angle, n._radius);

/** Radius of an inner node's rosette; grows with how much is built on it. */
function rosetteRadius(n) {
  if (n === state.root) return 104;
  const d = Math.sqrt(dependents(n));
  return n.type === "core_lib" ? 58 + d * 3 : (isWhole() ? 15 : 20) + d * 3;
}

// ---- drawing -----------------------------------------------------------------

/** Always one curve with the same commands, so a line can morph between views. */
function branch(n) {
  const parent = byId.get(n._parent);
  const end = n._radius - (n._leaf ? 5 : rosetteRadius(n));
  const centred = parent === state.root;
  const start = !centred ? parent._radius : isWhole() ? FRAME + 12 : rosetteRadius(parent) - 2;
  const from = centred ? n._angle : parent._angle;
  const mid = start + (end - start) * 0.52;
  return `M${xy(from, start)}C${xy(from, mid)} ${xy(n._angle, mid)} ${xy(n._angle, end)}`;
}

/** One engraved mark per kind, told apart by form so colour can mean something else. */
function mark(kind, r) {
  const circle = (q) => `M${q} 0A${q} ${q} 0 1 1 ${-q} 0A${q} ${q} 0 1 1 ${q} 0Z`;
  switch (kind) {
    case "wallet":
      return circle(r);
    case "app":
      return circle(r) + circle(r * 0.5);
    case "mint_instance": {
      // a coin with a milled edge
      let d = circle(r * 0.62);
      for (let i = 0; i < 12; i++) {
        const t = (i * Math.PI) / 6;
        const p = (q, o) => `${(q * Math.cos(t + o)).toFixed(2)} ${(q * Math.sin(t + o)).toFixed(2)}`;
        d += `M${p(r * 0.82, -0.1)}L${p(r * 1.2, -0.08)}L${p(r * 1.2, 0.08)}L${p(r * 0.82, 0.1)}Z`;
      }
      return d;
    }
    case "mint_software":
      return circle(r) + circle(r * 0.72) + circle(r * 0.36);
    case "library":
      return `M0 ${-r * 1.25}L${r * 1.25} 0L0 ${r * 1.25}L${-r * 1.25} 0Z`;
    case "binding":
      return `M0 ${-r * 1.2}L${r * 1.15} ${r * 0.9}H${-r * 1.15}Z`;
    default:
      return `M${-r * 0.9} ${-r * 0.9}H${r * 0.9}V${r * 0.9}H${-r * 0.9}Z`;
  }
}

function shorten(name, max = 28) {
  const clean = name.replace(/^https?:\/\//, "");
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** The version a project declares or runs; branches have room to show it. */
function versionOf(n) {
  const e = n._edge;
  if (e?.type === "runs") return e.sources[0]?.ref?.match(/^version .*?(\d[\w.+-]*)$/)?.[1] ?? "";
  if (e?.type !== "depends_on" || !e.declared_range || e.declared_range === "*") return "";
  return e.declared_range.startsWith("git:") ? "git" : shorten(e.declared_range, 14);
}

function shortName(n) {
  const repo = n.id.split("/").pop();
  // "mintd (cdk-mintd)" says the same thing twice; "Nutshell (mint)" does not.
  const repeats = n.name.endsWith(`(${repo})`) && !n.tags.includes("facet");
  return n.type === "core_lib" || repeats ? repo : shorten(n.name);
}

function setup() {
  world = svg.append("g");
  hub = world.append("g").attr("class", "hub");
  lines = world.append("g").attr("class", "lines");
  relations = world.append("g").attr("class", "relations");
  things = world.append("g");

  // The hub has one lobe per NUT, so the seal changes when the protocol does.
  const nuts = graph.nodes.filter((n) => n.type === "nut");
  hub.append("circle").attr("r", FRAME + 12).attr("class", "ground");
  hub
    .append("path")
    .attr("class", "guilloche")
    .attr("d", rosette({ outer: 98, inner: 52, lobes: nuts.length, lines: 10, twist: 0.3 }));
  hub
    .append("path")
    .attr("class", "guilloche frame")
    .attr("d", rosette({ outer: FRAME + 10, inner: FRAME - 14, lobes: nuts.length * 2, lines: 6, twist: 0.2 }));
  hub.append("text").attr("class", "hubname").attr("dy", "0.36em").text("Cashu");

  stage(byId.get("spec"));
  layout();
  const centre = hub
    .selectAll(".node")
    .data([byId.get("spec"), ...nuts], (n) => n.id)
    .join("g")
    .attr("class", (n) => `node ${n.type} ${n.tags.includes("legacy") ? "legacy" : ""}`)
    .attr("transform", (n) => `translate(${at(n)})`)
    .call(interactive);
  centre.append("circle").attr("r", (n) => (n.type === "spec" ? 98 : 17)).attr("class", "hit");
  centre
    .filter((n) => n.type === "nut")
    .append("text")
    .attr("dy", "0.36em")
    .text((n) => n.id.slice(4));

  zoom = d3
    .zoom()
    .scaleExtent([0.2, 6])
    .on("zoom", (ev) => {
      world.attr("transform", ev.transform);
      thin(ev.transform.k);
    });
  svg.call(zoom).on("click", () => select(null));
  addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape") return;
    if (!$("panel").hidden) select(null);
    else if (!isWhole()) enter(byId.get(state.root._home));
  });
}

function interactive(node) {
  node
    .on("pointerenter", (ev, n) => {
      if (ev.pointerType === "touch") return;
      state.hover = n;
      light();
      showTag(ev, n);
    })
    .on("pointermove", (ev, n) => ev.pointerType !== "touch" && showTag(ev, n))
    .on("pointerleave", () => {
      state.hover = null;
      light();
      $("tag")?.remove();
    })
    .on("click", (ev, n) => {
      ev.stopPropagation();
      if (!isHub(n) || n === state.root) return select(n);
      $("tag")?.remove();
      enter(n);
      // Keep an open panel in step with what is now at the centre.
      if (state.selected) select(n);
    });
}

/** Put `root` at the centre and move everything that stays to its new place. */
function enter(root, { animate = true, record = true } = {}) {
  const first = !state.root;
  if (root === state.root) return;
  state.root = root;
  state.hover = null;
  $("tag")?.remove();
  stage(root);
  layout();

  const still = !animate || first || matchMedia("(prefers-reduced-motion: reduce)").matches;
  const time = still ? 0 : 900;
  const move = d3.transition().duration(time).ease(d3.easeCubicInOut);
  const whole = isWhole();

  // The hover fade would otherwise chase every frame of this move.
  world.classed("moving", true).classed("quiet", false);
  move.on("end.settle", () => state.root === root && world.classed("moving", false));
  relations.selectAll("path").remove();
  hub.interrupt().style("display", null).transition(move).style("opacity", whole ? 1 : 0).on("end", () => {
    if (!isWhole()) hub.style("display", "none");
  });

  lines
    .selectAll(".branch")
    .data(shown, (n) => n.id)
    .join(
      (add) => add.append("path").attr("d", branch).attr("opacity", still ? 1 : 0),
      (keep) => keep,
      (gone) => gone.transition().duration(time / 3).attr("opacity", 0).remove(),
    )
    .attr("class", (n) => `branch ${n._ink}`)
    .attr("stroke-width", (n) => (n._leaf ? 0.7 + rankOf(n) * 0.9 : 1.6) * (whole ? 1 : 1.25))
    .transition(move)
    .attr("opacity", 1)
    .attr("d", branch);

  things
    .selectAll(".node")
    .data(whole ? shown : [root, ...shown], (n) => n.id)
    .join(
      (add) =>
        add
          .append("g")
          .attr("opacity", still ? 1 : 0)
          .attr("transform", (n) => `translate(${at(n)})`)
          .call(interactive),
      (keep) => keep,
      (gone) => gone.transition().duration(time / 3).attr("opacity", 0).remove(),
    )
    .order() // the centre lies under the names around it
    .attr("class", (n) => `node ${n._ink ?? ""} ${n.type} ${n._leaf && n !== root ? "" : "inner"}`)
    .each(drawNode)
    .transition(move)
    .attr("opacity", 1)
    .attr("transform", (n) => `translate(${at(n)})`);

  // Names turn to their new angle, so let them come in once the move is under way.
  things.selectAll(".node text").attr("opacity", still ? 1 : 0).transition().delay(time * 0.55).duration(time * 0.4).attr("opacity", 1);

  applyFilter();
  applyTime();
  thin();
  refreshKey();
  buildTabs();
  if (record) remember(true);
  moveTo(fit(), time);
}

function drawNode(n) {
  const g = d3.select(this);
  g.selectAll("*").remove();
  if (n._leaf && n !== state.root) {
    g.append("path")
      .attr("class", "mark")
      .attr("fill-rule", "evenodd")
      .attr("d", mark(n.type, (isWhole() ? 3 : 4) + rankOf(n) * 4));
    const flip = Math.cos(n._angle) < -1e-6;
    const name = g
      .append("text")
      .attr("class", "name")
      .attr("data-size", labelSize(n))
      .attr("font-size", labelSize(n))
      .attr("dy", "0.34em")
      .attr("transform", `rotate(${(n._angle * 180) / Math.PI + (flip ? 180 : 0)})`)
      .attr("x", flip ? -13 : 13)
      .attr("text-anchor", flip ? "end" : "start")
      .attr("font-weight", 400 + Math.round(rankOf(n) * 300));
    const version = isWhole() ? "" : versionOf(n);
    const label = () => name.append("tspan").text(shortName(n));
    const detail = () => name.append("tspan").attr("class", "version").attr("font-size", 13).text(version);
    if (!version) label();
    else if (flip) {
      // Read outward from the rim on both sides: name first, then version.
      detail();
      label().attr("dx", 8);
    } else {
      label();
      detail().attr("dx", 8);
    }
    return;
  }

  const outer = rosetteRadius(n);
  const core = n.type === "core_lib" || n === state.root;
  g.append("circle").attr("r", outer).attr("class", "ground");
  const lobes = Math.min(40, Math.max(9, Math.round(dependents(n) / 4)));
  g.append("path")
    .attr("class", "guilloche")
    .attr(
      "d",
      n.type === "core_lib"
        ? rosette({ outer, inner: outer * 0.56, lobes, lines: 12, twist: 0.25 })
        : seal(n.id, outer, n === state.root ? 0.56 : undefined),
    );
  const name = shortName(n);
  // In the lower half of a branch the fan opens downward, so the name goes on top.
  const above = !isWhole() && Math.sin(n._angle) > 0.25;
  const text = g
    .append("text")
    .attr("class", core ? "corename" : "innername")
    .attr("dy", core ? "0.36em" : above ? -outer - 7 : outer + (isWhole() ? 14 : 18))
    .text(name);
  // A centred name has to fit the hole in its rosette.
  if (core) text.attr("font-size", Math.min(n === state.root ? 30 : 21, (outer * 1.0) / (name.length * 0.56)));
  else text.attr("font-size", isWhole() ? 15 : 17);
}

// ---- level of detail -----------------------------------------------------------

/** A name smaller than this on screen is a smudge, not a label. */
const LEGIBLE_PX = 8.5;
/** The size the best-known names are allowed to shrink to, and how many of them there are. */
const FAINT_PX = 6;
const KEEP_NAMES = 24;
let scaleNow = 1;

/**
 * Show only the names that can be read at this zoom. Size already follows rank,
 * so the well-known projects are the ones that stay, and the rest appear as the
 * reader moves in. A hidden name still shows for the node being pointed at or
 * selected, and its mark never goes away. Only the whole map is thinned.
 */
function thin(k = scaleNow) {
  scaleNow = k;
  let hidden = 0;
  // On a small window almost nothing clears the bar, and a map with no names says
  // nothing: the best-known projects stay down to a smaller size.
  const sizes = world.selectAll("text.name").nodes().map((t) => Number(t.dataset.size)).sort((a, b) => b - a);
  const leading = sizes[Math.min(KEEP_NAMES, sizes.length) - 1] ?? Infinity;
  world.selectAll("text.name").each(function () {
    const size = Number(this.dataset.size);
    // A branch is where names and versions are read, so it shows all of them.
    const small = isWhole() && size * k < (size >= leading ? FAINT_PX : LEGIBLE_PX);
    if (small) hidden++;
    this.classList.toggle("small", small);
  });
  const hint = $("zoomhint");
  if (hint) hint.hidden = !hidden;
}

// ---- framing -------------------------------------------------------------------

/** Centre a box of the map in the part of the stage the panel leaves uncovered. */
function frame(box, maxScale = Infinity) {
  let { clientWidth: w, clientHeight: h } = svg.node();
  const top = isWhole() && w > 800 ? 0 : $("tabs").offsetHeight; // the whole map clears the tabs by itself
  const panel = $("panel").getBoundingClientRect(); // all zeros while hidden
  if (panel.width < w) w -= panel.width; // beside the map
  else h -= panel.height; // over the bottom of it, on a phone
  const k = Math.min((w - 24) / box.width, (h - top - 20) / box.height, maxScale);
  return d3.zoomIdentity
    .translate(w / 2, top + (h - top) / 2)
    .scale(k)
    .translate(-(box.x + box.width / 2), -(box.y + box.height / 2));
}

/** A box around these projects, out to the ends of their names. */
function around(nodes) {
  const points = nodes.flatMap((n) => {
    const [x, y] = at(n);
    if (!n._leaf || n === state.root) {
      const r = rosetteRadius(n) + 20;
      return [[x - r, y - r], [x + r, y + r]];
    }
    const letters = shortName(n).length * labelSize(n) * 0.5 + (isWhole() ? 0 : versionOf(n).length * 7 + 8);
    return [[x, y], xy(n._angle, rim + 18 + letters)];
  });
  const [x0, x1] = d3.extent(points, (p) => p[0]);
  const [y0, y1] = d3.extent(points, (p) => p[1]);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** On a phone the whole rim is a thumbnail: open on the spec and the hubs around it instead. */
const HUBS = { x: -470, y: -470, width: 940, height: 940 };
const narrow = () => matchMedia("(max-width: 800px)").matches;
const fit = () =>
  isWhole() && narrow() ? frame(HUBS, 1.4) : frame(around(isWhole() ? shown : [...shown, state.root]), 1.4);

function moveTo(transform, time = 650) {
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  svg
    .transition()
    .duration(still ? 0 : time)
    .ease(d3.easeCubicInOut)
    .call(zoom.transform, transform);
}

/** Bring a project into view: step into a hub, or move to a leaf where it lives. */
function reveal(n) {
  if (n.type === "nut" || n.type === "spec") enter(byId.get("spec"));
  else if (isHub(n)) enter(n);
  else if (n._radius === undefined && n._home && !unplaced.includes(n)) {
    // A branch of one or two says less than its place on the whole map.
    const home = byId.get(n._home);
    enter(family.get(home.id).length > 3 ? home : byId.get("spec"));
  }
  // Names in a branch are already readable, so only the whole map needs to move in.
  const close = isWhole() && n._leaf && n._radius !== undefined;
  if (!close) return moveTo(fit(), 900);
  const [x, y] = at(n);
  moveTo(frame({ x: x - 190, y: y - 190, width: 380, height: 380 }, 1.6));
}

// ---- interaction ---------------------------------------------------------------

/** Keep the active node, everything it touches and its path to the centre in ink. */
function light() {
  const active = state.hover ?? state.selected;
  // In a branch the centre relates to everything, so lighting it would say nothing.
  const on = Boolean(active) && active._radius !== undefined && (isWhole() || active !== state.root);
  world.classed("quiet", on);
  relations.selectAll("path").remove();
  if (!on) return;

  const lit = new Set([active.id]);
  for (let n = active; n?._parent; n = byId.get(n._parent)) lit.add(n._parent);
  const below = (n) => {
    for (const k of kids.get(n.id) ?? []) {
      lit.add(k.id);
      below(k);
    }
  };
  if (active.type !== "nut") below(active);
  const path = new Set(lit);

  // Relations the tree itself does not draw.
  const others = [];
  for (const e of active.type === "spec" ? [] : edgesOf.get(active.id)) {
    const other = byId.get(e.from === active.id ? e.to : e.from);
    if (other._radius === undefined || active._parent === other.id || other._parent === active.id) continue;
    lit.add(other.id);
    others.push({ e, other });
  }
  const bend = (n) => xy(n._angle, Math.max(rim * 0.15, n._radius * 0.45));
  relations
    .selectAll("path")
    .data(others)
    .join("path")
    .attr("class", ({ e }) => e.type)
    .attr("d", ({ other }) => `M${at(active)}C${bend(active)} ${bend(other)} ${at(other)}`);
  world
    .selectAll(".node")
    .classed("lit", (n) => lit.has(n.id))
    .classed("active", (n) => n === active);
  world.selectAll(".branch").classed("lit", (n) => path.has(n.id));
}

/** The whole map and its largest families, always one click away. */
function buildTabs() {
  const path = isWhole() ? [] : lineage(state.root);
  const cores = (family.get("spec") ?? [])
    .filter((n) => n.type === "core_lib")
    .sort((a, b) => dependents(b) - dependents(a));
  const tab = (n, label, current) =>
    `<button type="button" data-view="${esc(n.id)}"${current ? ' aria-current="true"' : ""}>${esc(label)}</button>`;
  const inCore = cores.includes(path[0]);
  const deeper = inCore ? path.slice(1) : path;
  $("tabs").innerHTML =
    tab(byId.get("spec"), "Whole map", isWhole()) +
    cores
      .map((n) => {
        const here = path[0] === n;
        const below = here ? deeper.map((d) => `<i>/</i>${tab(d, shortName(d), d === state.root)}`).join("") : "";
        return tab(n, shortName(n), here && !deeper.length) + below;
      })
      .join("") +
    (inCore ? "" : deeper.map((d) => tab(d, shortName(d), d === state.root)).join(""));
  for (const b of $("tabs").querySelectorAll("button")) {
    b.addEventListener("click", () => {
      const n = byId.get(b.dataset.view);
      if (state.selected) select(null);
      $("panel").hidden = true;
      if (n === state.root) moveTo(fit());
      enter(n);
      $("tabs").querySelector("[aria-current]")?.focus({ preventScroll: true });
    });
  }
}

/** Views are history entries, so the browser's Back button steps back out. */
function remember(push) {
  const url = new URL(location.href);
  const set = (key, value) => (value ? url.searchParams.set(key, value) : url.searchParams.delete(key));
  set("view", isWhole() ? "" : state.root.id);
  set("node", state.selected?.id);
  set("until", state.until);
  history[push ? "pushState" : "replaceState"](null, "", url);
}

function openFromUrl(animate) {
  const params = new URLSearchParams(location.search);
  const node = byId.get(params.get("node"));
  const view = byId.get(params.get("view"));
  enter(view && isHub(view) ? view : byId.get("spec"), { animate, record: false });
  if (node) select(node, { focus: true });
  else select(null);
}

function showTag(ev, n) {
  const tag =
    $("tag") ?? document.body.appendChild(Object.assign(document.createElement("div"), { id: "tag" }));
  const e = n._edge;
  let about = "";
  if (e?.type === "depends_on") {
    const range = e.declared_range?.startsWith("git:") ? "from git" : e.declared_range;
    about = `${byId.get(e.to).name} ${range}, ${LAG[e.lag]}`;
  } else if (e?.type === "runs") {
    about = `Runs ${byId.get(e.to).name}`;
  } else if (n.type === "nut") {
    about = `Implemented by ${edgesOf.get(n.id).length}`;
  }
  if (isHub(n) && n !== state.root && n.type !== "spec") about += `${about ? ". " : ""}Click to step inside`;
  tag.innerHTML = `<b>${esc(n.name)}</b> ${KINDS[n.type]}${about ? `<br>${esc(about)}` : ""}`;
  tag.style.left = `${Math.min(ev.clientX + 16, innerWidth - tag.offsetWidth - 8)}px`;
  tag.style.top = `${Math.min(ev.clientY + 16, innerHeight - tag.offsetHeight - 8)}px`;
}

function select(n, { focus = false } = {}) {
  state.selected = n;
  state.hover = null;
  light();
  if (!n) {
    const wasOpen = !$("panel").hidden;
    $("panel").hidden = true;
    remember(false);
    if (wasOpen && !isWhole()) moveTo(fit());
    return;
  }
  const wasClosed = $("panel").hidden;
  openPanel(describe(n));
  if (focus) reveal(n);
  else if (wasClosed && !isWhole()) moveTo(fit()); // keep the whole branch beside the panel
  light();
  remember(false);
}

function openPanel(html) {
  const panel = $("panel");
  panel.innerHTML = `<button type="button" class="close">Close</button>${html}`;
  panel.hidden = false;
  panel.scrollTop = 0;
  panel.querySelector(".close").addEventListener("click", () => select(null));
  for (const a of panel.querySelectorAll("[data-node]")) {
    a.addEventListener("click", (ev) => {
      ev.preventDefault();
      select(byId.get(a.dataset.node), { focus: true });
    });
  }
}

const nodeLink = (n) =>
  `<a href="?node=${encodeURIComponent(n.id)}" data-node="${esc(n.id)}">${esc(n.name)}</a>`;

function describe(n) {
  const m = n.metrics ?? {};
  const edges = edgesOf.get(n.id);
  const out = [
    `<svg class="seal" viewBox="-52 -52 104 104" aria-hidden="true"><path d="${seal(n.id, 50)}" /></svg>`,
    `<h1>${esc(n.name)}</h1>`,
    `<p class="kind">${KINDS[n.type]}${n.language ? `, ${esc(n.language)}` : ""}${["archived", "unmaintained"].includes(n.status) ? `, ${n.status}` : ""}</p>`,
  ];
  if (n.homepage && n.homepage !== n.url) {
    out.push(`<p class="try"><a href="${esc(n.homepage)}" target="_blank" rel="noopener">Try it: ${esc(n.homepage.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, ""))}</a></p>`);
  }
  if (n.url) {
    out.push(`<p><a href="${esc(n.url)}" target="_blank" rel="noopener">${esc(n.url.replace(/^https?:\/\//, ""))}</a></p>`);
  }
  if (!["nut", "spec", "org", "mint_instance"].includes(n.type)) {
    out.push(`<p><a href="./project.html?id=${encodeURIComponent(n.id)}">Status page and badge</a></p>`);
  }
  if (n.platforms?.length) {
    out.push(`<p class="tags">${n.platforms.map((p) => `<span>${PLATFORMS[p] ?? esc(p)}</span>`).join("")}</p>`);
  }
  if (n.description && n.type !== "nut") out.push(`<p>${esc(n.description)}</p>`);

  const scan = (n.sources ?? []).find((s) => s.kind === "source-scan");
  const fork = edges.find((e) => e.type === "fork_of" && e.from === n.id);
  if (n.linkage === "own_implementation") {
    const where = scan ? `, in <a href="${esc(scan.url)}" target="_blank" rel="noopener">${esc(scan.ref)}</a>` : "";
    out.push(`<p class="why">Implements Cashu itself${where}, so it connects straight to the spec.</p>`);
  } else if (n.linkage in UNPLACED) {
    const [label, why] = UNPLACED[n.linkage];
    out.push(`<p class="why"><b>${label}.</b> ${why}</p>`);
  } else if (n.linkage === "repo_unavailable") {
    out.push(`<p class="why">The listed repository is deleted, private or empty.</p>`);
  } else if (fork) {
    out.push(`<p class="why">Carries its own copy of ${nodeLink(byId.get(fork.to))}.</p>`);
  }

  const facts = [
    ["Stars", m.stars],
    ["Contributors", m.contributors],
    ["Downloads last month", m.downloads && m.downloads.toLocaleString("en-GB")],
    ["Last commit", m.last_commit && ago(m.last_commit)],
    ["Last release", m.last_release && ago(m.last_release)],
    ["Recommended on Nostr by", m.recommenders],
    ["Network", n.network && esc(n.network)],
    ["Units", n.units?.length && esc(n.units.join(", "))],
    ["Online, last 30 days", m.uptime !== undefined && `${Math.round(m.uptime * 1000) / 10}%`],
  ].filter(([, v]) => v);
  if (facts.length) {
    out.push(`<dl>${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl>`);
  }

  const uses = edges.filter((e) => e.type === "depends_on" && e.from === n.id);
  if (uses.length) out.push(`<h2>Depends on</h2><ul>${uses.map((e) => usage(e, byId.get(e.to))).join("")}</ul>`);

  const runs = edges.find((e) => e.type === "runs" && e.from === n.id);
  if (runs) {
    const version = n.software_version ?? runs.sources[0]?.ref?.match(/^version (.+)/)?.[1] ?? "";
    out.push(`<h2>Runs</h2><ul><li>${nodeLink(byId.get(runs.to))}<span>${esc(version)}</span></li></ul>`);
  }

  const nuts = edges.filter((e) => e.type === "implements" && e.from === n.id).map((e) => byId.get(e.to));
  if (nuts.length) {
    nuts.sort((a, b) => a.id.localeCompare(b.id));
    const numerals = nuts.map(
      (t) => `<a href="?node=${t.id}" data-node="${t.id}" title="${esc(t.name)}">${t.id.slice(4)}</a>`,
    );
    out.push(`<h2>Implements ${nuts.length} NUT${nuts.length > 1 ? "s" : ""}</h2><p class="nuts">${numerals.join(" ")}</p>`);
  }

  const by = edges.filter((e) => e.type === "depends_on" && e.to === n.id);
  if (by.length) {
    const risk = { behind_major: 0, behind_minor: 1, unknown: 2, ahead: 3, up_to_date: 4 };
    const behind = by.filter((e) => e.lag === "behind_major").length;
    by.sort((a, b) => Number(visible.has(b.from)) - Number(visible.has(a.from)) || risk[a.lag] - risk[b.lag]);
    out.push(
      `<h2>${by.length === 1 ? "1 project depends" : `${by.length} projects depend`} on it</h2>`,
      `<p>${behind ? `${behind} of them ${behind > 1 ? "are" : "is"} a breaking release behind. ` : ""}<a href="./impact.html?lib=${encodeURIComponent(n.id)}">See who a release would reach</a></p>`,
      `<ul>${by.slice(0, 40).map((e) => usage(e, byId.get(e.from))).join("")}</ul>`,
    );
    if (by.length > 40) out.push(`<p>The other ${by.length - 40} are on the release impact page.</p>`);
  }

  const claimed = edges.filter((e) => e.type === "implements" && e.to === n.id).map((e) => byId.get(e.from));
  if (claimed.length) {
    claimed.sort(
      (a, b) =>
        Number(a.type === "mint_instance") - Number(b.type === "mint_instance") || a.name.localeCompare(b.name),
    );
    const rows = claimed.map((c) => `<li>${nodeLink(c)}<span>${KINDS[c.type]}</span></li>`);
    out.push(`<h2>Implemented by ${claimed.length}</h2><ul>${rows.join("")}</ul>`);
  }
  const mints = edges.filter((e) => e.type === "runs" && e.to === n.id).map((e) => byId.get(e.from));
  if (mints.length) {
    out.push(
      `<h2>${mints.length === 1 ? "1 mint runs" : `${mints.length} mints run`} it</h2><ul>${mints.map((c) => `<li>${nodeLink(c)}</li>`).join("")}</ul>`,
    );
  }
  return out.join("");
}

function usage(e, other) {
  const range = e.declared_range?.startsWith("git:") ? "git" : (e.declared_range ?? "");
  const ink = { behind_major: "behind", unknown: "unknown" }[e.lag] ?? "current";
  return `<li>${nodeLink(other)}<span class="${ink}" title="${LAG[e.lag]}">${esc(range)}</span></li>`;
}

// ---- stub ----------------------------------------------------------------------

function buildKey() {
  const line = (ink, text) =>
    `<li><svg viewBox="0 0 34 12" aria-hidden="true"><path class="branch ${ink}" d="M1 10C12 10 18 2 33 2" /></svg>${text}<span data-ink="${ink}"></span></li>`;
  const kind = (t) =>
    `<li><button type="button" aria-pressed="true" data-kind="${t}" title="Show or hide"><svg viewBox="-8 -8 16 16" aria-hidden="true"><path fill-rule="evenodd" d="${mark(t, 5.5)}" /></svg>${KINDS[t]}<span></span></button></li>`;
  // On a phone the key is folded away until asked for; beside the map it is always open.
  const phone = matchMedia("(max-width: 800px)");
  $("key").innerHTML =
    `<details${phone.matches ? "" : " open"}><summary>Key: what the lines and marks mean</summary>` +
    `<h2>Lines</h2><ul>${line("current", "On the current major")}${line("behind", "Breaking release behind")}${line("unknown", "Version unknown")}${line("mint", "Live mint")}${line("plain", "Other links")}</ul>` +
    `<h2>Marks</h2><ul>${RIM_KINDS.map(kind).join("")}</ul>` +
    `<p>Larger names are more popular and more active. Click a rosette to step inside it.</p>` +
    `<p id="zoomhint" hidden>Smaller names appear as you zoom in.</p></details>`;
  phone.addEventListener("change", () => ($("key").querySelector("details").open = !phone.matches));
  for (const b of $("key").querySelectorAll("button")) {
    b.addEventListener("click", () => {
      const hide = !state.hidden.has(b.dataset.kind);
      if (hide) state.hidden.add(b.dataset.kind);
      else state.hidden.delete(b.dataset.kind);
      b.setAttribute("aria-pressed", String(!hide));
      applyFilter();
    });
  }

  $("unplaced").textContent = `${unplaced.length} projects aren't on the map`;
  $("unplaced").addEventListener("click", () => {
    select(null);
    const groups = Object.entries(UNPLACED).map(([key, [label, why]]) => {
      const list = unplaced.filter((n) => n.linkage === key);
      if (!list.length) return "";
      list.sort((a, b) => rankOf(b) - rankOf(a) || a.name.localeCompare(b.name));
      const rows = list.map((n) => `<li>${nodeLink(n)}<span>${KINDS[n.type]}</span></li>`);
      return `<h2>${label} (${list.length})</h2><p>${why}</p><ul>${rows.join("")}</ul>`;
    });
    openPanel(
      `<h1>Not on the map</h1><p>Listed as Cashu projects, but we found nothing that connects them to the rest.</p>${groups.join("")}`,
    );
    moveTo(fit());
  });
}

// ---- growth over time ----------------------------------------------------------

/** Cashu's first code; repos older than this were something else before they did Cashu. */
const EPOCH = "2022-09";
const months = [];

/** The month a project's repo was created, "2024-03". Undated things have always been there. */
const bornIn = (n) => (n.created_at ?? n.metrics?.created_at ?? "").slice(0, 7);

/**
 * Is this on the map as of the chosen month? Mints carry no start date, so they
 * are only shown for today rather than guessed at.
 */
function alive(n) {
  if (!state.until) return true;
  if (n.type === "mint_instance") return false;
  return bornIn(n) <= state.until;
}

/** Fade out what did not exist yet. A link needs both of its ends. */
function applyTime() {
  world?.selectAll(".node").classed("unborn", (n) => !alive(n));
  world?.selectAll(".branch").classed("unborn", (n) => !alive(n) || !alive(byId.get(n._home) ?? n));
  const out = $("asof");
  if (!out) return;
  const count = shown.filter((n) => n._leaf && n.type !== "mint_instance" && alive(n)).length;
  const when = state.until
    ? new Date(`${state.until}-15T00:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" })
    : "Today";
  out.textContent = `${when} · ${count} project${count === 1 ? "" : "s"}${state.until ? " of today's, by when each began" : ""}`;
}

function wireTime() {
  const now = new Date().toISOString().slice(0, 7);
  let [y, m] = EPOCH.split("-").map(Number);
  for (let month = EPOCH; month <= now; month = `${y}-${String(m).padStart(2, "0")}`) {
    months.push(month);
    if (m === 12) y++;
    m = (m % 12) + 1;
  }
  const slider = $("when");
  const play = $("play");
  slider.max = String(months.length - 1);
  const wanted = months.indexOf(new URLSearchParams(location.search).get("until"));
  slider.value = String(wanted >= 0 ? wanted : months.length - 1);
  let timer;
  const stop = () => {
    clearInterval(timer);
    timer = undefined;
    play.textContent = "Play";
  };
  const show = (i, record = true) => {
    slider.value = String(i);
    // The last step is today, with nothing hidden.
    state.until = i >= months.length - 1 ? null : months[i];
    slider.setAttribute("aria-valuetext", state.until ?? "today");
    applyTime();
    if (record) remember(false);
  };
  slider.addEventListener("input", () => {
    stop();
    show(Number(slider.value));
  });
  play.addEventListener("click", () => {
    if (timer) return stop();
    let i = Number(slider.value) >= months.length - 1 ? 0 : Number(slider.value);
    show(i, false);
    play.textContent = "Pause";
    timer = setInterval(() => {
      if (++i >= months.length - 1) stop();
      show(Math.min(i, months.length - 1), !timer);
    }, 140);
  });
  // Someone who has asked for less motion gets the slider, which moves only when they move it.
  play.hidden = matchMedia("(prefers-reduced-motion: reduce)").matches;
  $("time").addEventListener("submit", (ev) => ev.preventDefault());
  $("time").hidden = false;
  show(Number(slider.value), false);
}

function applyFilter() {
  world.selectAll(".node, .branch").classed("gone", (n) => n._leaf && n !== state.root && state.hidden.has(n.type));
}

/** The key counts what is in view, so it describes the branch you are in. */
function refreshKey() {
  for (const el of $("key").querySelectorAll("[data-ink]")) {
    el.textContent = shown.filter((n) => n._ink === el.dataset.ink).length;
  }
  for (const b of $("key").querySelectorAll("[data-kind]")) {
    const count = shown.filter((n) => n._leaf && n.type === b.dataset.kind).length;
    b.querySelector("span").textContent = count;
    b.parentElement.hidden = !count;
  }
}

function wireSearch() {
  const input = $("search");
  const results = $("results");
  const pool = graph.nodes.filter((n) => visible.has(n.id) || n.linkage);
  const score = (n, q) => {
    const name = n.name.toLowerCase();
    if (name === q) return 0;
    if (name.startsWith(q)) return 1;
    if (name.includes(q)) return 2;
    return [n.id, ...n.aliases].some((x) => x.toLowerCase().includes(q)) ? 3 : 9;
  };
  const find = () => {
    const q = input.value.trim().toLowerCase();
    if (!q) return [];
    return pool
      .map((n) => ({ n, s: score(n, q) }))
      .filter(({ s }) => s < 9)
      .sort((a, b) => a.s - b.s || rankOf(b.n) - rankOf(a.n))
      .slice(0, 8)
      .map(({ n }) => n);
  };
  const close = () => {
    results.hidden = true;
    results.innerHTML = "";
  };
  const go = (n) => {
    input.value = "";
    close();
    select(n, { focus: true });
  };
  input.addEventListener("input", () => {
    const hits = find();
    results.hidden = !input.value.trim();
    results.innerHTML = hits.length
      ? hits
          .map((n) => `<li><button type="button" data-id="${esc(n.id)}">${esc(n.name)}<span>${KINDS[n.type]}</span></button></li>`)
          .join("")
      : `<li class="none">Nothing matches. Try part of the name or the repo.</li>`;
    for (const b of results.querySelectorAll("button")) {
      b.addEventListener("click", () => go(byId.get(b.dataset.id)));
    }
  });
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && find()[0]) go(find()[0]);
    if (ev.key === "ArrowDown") results.querySelector("button")?.focus();
  });
  document.addEventListener("click", (ev) => $("find").contains(ev.target) || close());
}
