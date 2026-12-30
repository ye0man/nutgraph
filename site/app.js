import { branchTween, mix, placeBranch, play, sweep, turningPreference, takeFrame } from "./motion.js";
import { alive, linkAlive, projectCount, wireTime } from "./timeline.js";
import * as d3 from "https://cdn.jsdelivr.net/npm/d3@7/+esm";
import { KINDS, PLATFORMS, ago, esc, liveMintCount, showFreshness, webUrl } from "./common.js";
import { isOff } from "./filter.js";
import { rosette, seal } from "./guilloche.js";
import { MAP_IN_PAGE, link, load, retry } from "./host.js";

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
  behind_patch: "a patch release behind",
  up_to_date: "on the current release line",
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
let world, turning, hub, lines, relations, things, zoom;

/**
 * `?card` draws the map as a picture for link previews: no controls, always
 * dark, with the name and the numbers beside it. The nightly job photographs
 * this at 1200x630 as og.png.
 */
const CARD = !MAP_IN_PAGE && new URLSearchParams(location.search).has("card");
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
    `<b>nutgraph</b><p>Cashu, in a nutshell ;)</p>` +
    `<dl><div><dt>${projects}</dt><dd>projects</dd></div><div><dt>${liveMintCount(g.nodes)}</dt><dd>live mints</dd></div><div><dt>${count("nut")}</dt><dd>NUTs</dd></div></dl>`;
  document.body.append(el);
  // Tells the photographer the picture is ready.
  document.body.dataset.ready = "true";
}

load.graph()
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
    else wireTime($, (until, record) => {
      state.until = until;
      applyTime();
      if (record) remember(false);
    });
    $("boot").remove();
    openFromUrl(false);
    startTurning();
    addEventListener("popstate", () => openFromUrl(true));
    new ResizeObserver(() => state.selected || svg.call(zoom.transform, fit())).observe(svg.node());
  })
  .catch((err) => {
    $("boot").className = "error";
    $("boot").textContent = `Could not load the graph: ${err.message}. ${retry("build")}`;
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
/** How much larger names are drawn when hiding some kinds has left the others room. */
let grow = 1;
const MAX_GROW = 1.8;
const labelSize = (n) => (isWhole() ? 12 + 14 * rankOf(n) ** 2 : 14 + 8 * rankOf(n) ** 2) * grow;
/** Switched off in the key, by its mark or its line: still part of the view, but takes no room and is not drawn. */
const isHiddenKind = (n) => n !== state.root && isOff(n, state.hidden, kids);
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
  let everything = false;
  const weigh = (n, depth) => {
    const below = kids.get(n.id);
    const off = !everything && isHiddenKind(n);
    if (!below) return (n._weight = off ? 0 : labelSize(n) * (whole ? 1.18 : 1.3));
    n._reach = reach(n, depth);
    const children = below.reduce((s, k) => s + weigh(k, depth + 1), 14);
    if (off) return (n._weight = 0);
    // Room for its own rosette and name, measured where it sits rather than at the rim.
    return (n._weight = Math.max(children, (2 * rosetteRadius(n) + 36) / n._reach));
  };
  const order = (a, b) =>
    Number(kids.has(b.id)) - Number(kids.has(a.id)) ||
    INK_ORDER[a._ink] - INK_ORDER[b._ink] ||
    rankOf(b) - rankOf(a);

  const first = kids.get(state.root.id) ?? [];
  const gap = whole ? 9 : 4;
  const around = () => first.reduce((s, n) => s + weigh(n, 1) + (n._weight ? gap : 0), 0);
  // The whole map has a fixed rim, so room freed by hidden kinds goes to the names
  // that are left. A branch shrinks its rim instead, and the camera moves in.
  grow = 1;
  if (whole && state.hidden.size) {
    everything = true;
    const full = around();
    everything = false;
    grow = Math.min(MAX_GROW, Math.max(1, full / Math.max(around(), 1)));
  }
  for (const n of first) weigh(n, 1);
  let ring = [...first].sort(order);
  if (whole) {
    // Independent implementations sit between the big families and keep them apart.
    const cores = ring.filter((n) => n.type === "core_lib").sort((a, b) => b._weight - a._weight);
    const rest = ring.filter((n) => n.type !== "core_lib");
    const share = Math.ceil(rest.length / cores.length);
    ring = cores.flatMap((c, i) => [c, ...rest.slice(i * share, (i + 1) * share)]);
  }

  const total = Math.max(1, ring.reduce((s, n) => s + n._weight + (n._weight ? gap : 0), 0));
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
    from += turn(n._weight + (n._weight ? gap : 0));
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

/** Where a project's line runs: out from `from` at `start`, in to `angle` at `end`. */
function lineOf(n) {
  const parent = byId.get(n._parent);
  const centred = parent === state.root;
  return {
    from: centred ? n._angle : parent._angle,
    start: !centred ? parent._radius : isWhole() ? FRAME + 12 : rosetteRadius(parent) - 2,
    angle: n._angle,
    end: n._radius - (n._leaf ? 5 : rosetteRadius(n)),
  };
}

/** Always one curve with the same commands, so a line can morph between views. */
function curve({ from, start, angle, end }) {
  const mid = start + (end - start) * 0.52;
  return `M${xy(from, start)}C${xy(from, mid)} ${xy(angle, mid)} ${xy(angle, end)}`;
}
const branch = (n) => curve(lineOf(n));

// ---- slow rotation ---------------------------------------------------------------

/**
 * The whole map turns slowly clockwise. `spin` is how far it has turned, in
 * radians. Everything is drawn in the map's own unrotated frame and one group
 * is rotated, so nothing else in this file has to know, with two exceptions:
 * a name on the rim reads outward, so it flips when its side of the map changes
 * (orient), and anything read level (a hub's name, a NUT's number) is turned
 * back by the same amount (seat).
 */
let spin = 0;
const TURN_SECONDS = 300; // one full turn
const TURN_STEP_MS = 33; // names move a fraction of a pixel per step; faster buys nothing
const degrees = (radians) => ((radians * 180) / Math.PI).toFixed(3);

/** Where a project's group goes. Anything but a rim leaf stays level however far the map has turned. */
function seat(n, angle = n._angle, radius = n._radius, scale = 1) {
  const level = spin && !(n._leaf && n !== state.root) ? ` rotate(${degrees(-spin)})` : "";
  const grow = Math.abs(scale - 1) > 1e-3 ? ` scale(${scale.toFixed(4)})` : "";
  return `translate(${xy(angle, radius)})${level}${grow}`;
}

/** Turn the map to `angle`, keeping level things level and rim names reading outward. */
function setSpin(angle) {
  spin = angle % (2 * Math.PI);
  turning.attr("transform", spin ? `rotate(${degrees(spin)})` : null);
  turning.selectAll(".hubname").attr("transform", spin ? `rotate(${degrees(-spin)})` : null);
  turning.selectAll(".hub .node, .node.inner").each(function (n) {
    // One in the middle of a move is placed by that move.
    if (!n._now && n._radius !== undefined) this.setAttribute("transform", seat(n));
  });
  turning.selectAll("text.name").each(function (n) {
    if (!n._now && n._angle !== undefined && Math.cos(n._angle + spin) < -1e-6 !== this._flip) orient(this, n, n._angle);
  });
}

/** What stops the turning. `reason` is kept for the tests and for anyone wondering why it is still. */
const rotation = { on: true, gesture: false, moving: false, restAt: 0, reason: "" };
function mayTurn(now) {
  const stop = (reason) => {
    rotation.reason = reason;
    return false;
  };
  if (!rotation.on) return stop("switched off");
  if (CARD) return stop("picture");
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return stop("reduced motion");
  if (!matchMedia("(hover: hover)").matches) return stop("no pointer to pause it with");
  if (document.hidden) return stop("tab hidden");
  if (!state.root || !isWhole()) return stop("inside a branch");
  if (state.hover) return stop("pointing at a project");
  if (state.selected) return stop("a project is open");
  if (rotation.moving) return stop("view is changing");
  if (rotation.gesture) return stop("being dragged");
  if ($("play")?.textContent === "Pause") return stop("time is playing");
  if (now < rotation.restAt) return stop("resting");
  rotation.reason = "";
  return true;
}

/** Give the reader a moment after they stop interacting before the map moves again. */
const rest = (ms = 700) => (rotation.restAt = Math.max(rotation.restAt, performance.now() + ms));

function startTurning() {
  let last = performance.now();
  d3.timer(() => {
    const now = performance.now();
    const passed = now - last;
    if (passed < TURN_STEP_MS) return;
    last = now;
    if (!mayTurn(now)) return;
    // After a pause the clock has run on: never catch up, just carry on from here.
    setSpin(spin + (Math.min(passed, 100) / 1000) * ((2 * Math.PI) / TURN_SECONDS));
  });
  const button = $("turn");
  if (!button) return;
  rotation.on = turningPreference();
  const show = () => {
    button.setAttribute("aria-pressed", String(rotation.on));
    button.textContent = rotation.on ? "Stop turning" : "Turn";
  };
  show();
  button.hidden = CARD || !matchMedia("(hover: hover)").matches || matchMedia("(prefers-reduced-motion: reduce)").matches;
  button.addEventListener("click", () => {
    rotation.on = !rotation.on;
    turningPreference(rotation.on);
    show();
  });
}

// ---- moving between views --------------------------------------------------------

/** Where everything on screen is and how large, read before a view changes. */
function pose() {
  mover?.stop();
  mover = null;
  const was = new Map();
  // Put in place for a view that was left before they appeared: to the reader they are still new.
  const unseen = (layer) => new Set(layer.selectAll(".arriving > *").data().map((n) => n.id));
  was.newNodes = unseen(things);
  was.newLines = unseen(lines);
  was.root = state.root;
  for (const n of state.root ? [state.root, ...shown] : []) {
    if (n._radius === undefined) continue;
    const inner = !n._leaf || n === state.root;
    const size = inner ? 0 : (n._now?.size ?? labelSize(n));
    was.set(n.id, {
      ...takeFrame(n, lineOf),
      size,
      rosette: inner ? rosetteRadius(n) : 0,
    });
  }
  return was;
}

/**
 * A project's path from where it was to where it now belongs. It travels round
 * the centre, not across it: on a circular map a straight line between two
 * places on the rim cuts through everything in the middle.
 */
function travel(n, old) {
  // Something at the centre has no direction of its own: it leaves or arrives along the other end's.
  const a0 = old.radius < 1 ? n._angle : old.angle;
  const a1 = n._radius < 1 ? a0 : sweep(a0, n._angle);
  const inner = !n._leaf || n === state.root;
  // A hub keeps its rosette while it grows or shrinks to its new size.
  const grow = inner && old.rosette ? old.rosette / rosetteRadius(n) : 1;
  const size = !inner && old.size ? [old.size, labelSize(n)] : null;
  return (t) => ({
    angle: mix(a0, a1, t),
    radius: mix(old.radius, n._radius, t),
    scale: mix(grow, 1, t),
    size: size && mix(size[0], size[1], t),
  });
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
  // The camera moves `world`; the slow rotation turns everything inside it.
  turning = world.append("g").attr("class", "turning");
  hub = turning.append("g").attr("class", "hub");
  lines = turning.append("g").attr("class", "lines");
  relations = turning.append("g").attr("class", "relations");
  things = turning.append("g");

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
    .attr("transform", (n) => seat(n))
    .call(interactive);
  centre.append("circle").attr("r", (n) => (n.type === "spec" ? 98 : 17)).attr("class", "hit");
  centre
    .filter((n) => n.type === "nut")
    .append("text")
    .attr("dy", "0.36em")
    .text((n) => n.id.slice(4));

  // d3 asks for the stage's size whenever a zoom starts. Read from the element,
  // that makes the browser lay out everything just changed before the first frame.
  let size = [svg.node().clientWidth, svg.node().clientHeight];
  new ResizeObserver(([entry]) => (size = [entry.contentRect.width, entry.contentRect.height])).observe(svg.node());
  zoom = d3
    .zoom()
    .extent(() => [[0, 0], size])
    .scaleExtent([0.2, 6])
    .on("start", (ev) => {
      if (!ev.sourceEvent) return;
      rotation.gesture = true;
      // The reader has taken the camera: the move goes on without it.
      if (mover) mover.view = null;
    })
    .on("end", (ev) => {
      if (!ev.sourceEvent) return;
      rotation.gesture = false;
      rest(1500);
    })
    .on("zoom", (ev) => {
      world.attr("transform", ev.transform);
      thin(ev.transform.k);
    });
  if (MAP_IN_PAGE) sharePage();
  svg.call(zoom).on("click", () => select(null));
  wireZoom();
  addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape") return;
    if (!$("panel").hidden) select(null);
    else if (!isWhole()) enter(byId.get(state.root._home));
  });
}

/**
 * On a page that scrolls, the wheel and one finger belong to the page. Zooming
 * takes Ctrl or Command, which is also what a trackpad pinch reports, and moving
 * the map by touch takes two fingers. Someone who tries without is told.
 */
function sharePage() {
  const held = (ev) => ev.ctrlKey || ev.metaKey;
  zoom
    .filter((ev) => {
      if (ev.type === "wheel") return held(ev);
      if (ev.type === "touchstart") return ev.touches.length > 1;
      return !ev.ctrlKey && !ev.button;
    })
    // A pinch comes in many small steps and a wheel in few large ones, so d3's boost for Ctrl is capped.
    .wheelDelta((ev) => Math.max(-0.3, Math.min(0.3, -ev.deltaY * (ev.deltaMode === 1 ? 0.5 : ev.deltaMode ? 1 : 0.02))));
  let timer;
  const say = (text) => {
    const hint = $("gesture");
    if (!hint) return;
    hint.textContent = text;
    hint.classList.add("on");
    clearTimeout(timer);
    timer = setTimeout(() => hint.classList.remove("on"), 1400);
  };
  const key = /Mac|iPhone|iPad/.test(navigator.platform) ? "\u2318" : "Ctrl";
  svg
    // Without this the browser zooms the whole page once the map can go no further.
    .on("wheel.page", (ev) => {
      if (held(ev)) ev.preventDefault();
      else if (Math.abs(ev.deltaY) > Math.abs(ev.deltaX)) say(`Hold ${key} and scroll to zoom the map`);
    }, { passive: false })
    .on("touchmove.page", (ev) => ev.touches.length === 1 && !rotation.gesture && say("Use two fingers to move the map"), { passive: true });
}

/** Buttons for the camera, on a site that has them. */
function wireZoom() {
  let aim = null;
  const by = (factor) => () => {
    // Pressed again on the way, it goes on from where it was heading.
    const from = aim ?? d3.zoomTransform(svg.node());
    const [least, most] = zoom.scaleExtent();
    const k = Math.max(least, Math.min(most, from.k * factor));
    const { w, h, top } = uncovered();
    const middle = [w / 2, top + (h - top) / 2];
    const [x, y] = from.invert(middle);
    const to = (aim = d3.zoomIdentity.translate(middle[0] - x * k, middle[1] - y * k).scale(k));
    rest(1500);
    moveTo(to, 260);
    setTimeout(() => aim === to && (aim = null), 280);
  };
  $("zoomin")?.addEventListener("click", by(1.5));
  $("zoomout")?.addEventListener("click", by(1 / 1.5));
  $("zoomreset")?.addEventListener("click", () => moveTo(fit()));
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
      rest();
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
function enter(root, { animate = true, record = true, focusTab = false } = {}) {
  const first = !state.root;
  if (root === state.root) return;
  const was = pose();
  state.root = root;
  state.hover = null;
  $("tag")?.remove();
  stage(root);
  layout();

  const still = !animate || first || matchMedia("(prefers-reduced-motion: reduce)").matches;
  refreshKey();
  buildTabs();
  // Focusing makes the browser lay the page out, so it happens before the map changes, not after.
  if (focusTab) $("tabs").querySelector("[aria-current]")?.focus({ preventScroll: true });
  if (record) remember(true);
  draw(was, still ? 0 : MOVE_MS);
}

/** How long the move itself takes. Layout, lines, names and camera all run on this one clock. */
const MOVE_MS = 850;
/** What leaves fades out first, and the new view is built out of sight meanwhile. As in style.css. */
const LEAVE_MS = 240;
const ARRIVE_MS = 400;
/** How far into the move the arrivals start to appear. */
const ARRIVE_AT = 0.7;
/** Work per frame while building, and how long that may take before the rest goes in at once. */
const BUILD_MS = 8;
const BUILD_LIMIT_MS = 400;
/** The change of view under way: what stops it, and where its camera is heading. */
let mover = null;
/** Counts view changes, so work queued for one stops when the next begins. */
let drawing = 0;
/** Move an element under `group`, leaving it alone if it is there: moving it makes the browser lay it out again. */
const moveInto = (group, el) => el.parentNode === group.node() || group.node().append(el);

/**
 * Draw the staged view, moving whatever was already on screen (`was`, from
 * pose()) to its new place over `time` ms and bringing the camera along.
 *
 * In three parts, so that nothing competes with the move for the browser's time.
 * What leaves fades out while everything new is built and laid out unseen; only
 * then does the move start; and what is new appears as it comes to rest.
 */
function draw(was, time) {
  // Measure the window before touching the map. Asked afterwards, the browser has
  // to lay out every new name first, and that stall lands on the first frame.
  const camera = fit();
  const still = time === 0;
  const root = state.root;
  /** What each frame of the move does, given how far along it is. */
  const steps = [];
  /** Projects that stay are redrawn for the new view once what they are losing has faded out. */
  const redraw = [];
  headed = camera.k;
  // Versions belong to a branch, so they go and come with it; a filter leaves them be.
  const versions = !still && was.root !== root;
  const legible = legibleAt(headed);
  const whole = isWhole();
  const turn = ++drawing;
  const current = () => drawing === turn;
  // Arrivals and departures fade in CSS as a group. Faded one by one, each project and
  // each line becomes a layer of its own for the browser to combine on every frame: some 500.
  const arriving = [];
  const arrivalsIn = (layer) => {
    if (still) return layer;
    const group = layer.insert("g", ":first-child").attr("class", "passing arriving");
    arriving.push(group.node());
    return group;
  };
  const newLines = arrivalsIn(lines);
  const newThings = arrivalsIn(things);
  const arrive = (sel, group) => {
    return still ? sel : sel.each(function () { moveInto(group, this); });
  };
  /**
   * Match a layer to `data`: take what stays out of the groups earlier views left
   * it in, fade out what goes, and add what is new. Returns all, in order, and the new.
   */
  const match = (layer, group, selector, data, tag) => {
    const old = layer.selectAll(selector).data(data, (n) => n.id);
    const gone = old.exit();
    old.each(function () { moveInto(layer, this); }).order();
    if (still) gone.remove();
    else {
      const loose = gone.filter(function () { return this.parentNode === layer.node(); });
      if (!loose.empty()) {
        const leaving = layer.insert("g", ":first-child").attr("class", "passing leaving fresh");
        loose.each(function () { moveInto(leaving, this); });
      }
    }
    layer.selectAll(".passing").filter(function () { return !arriving.includes(this); }).each(function () {
      if (!this.childElementCount) return this.remove();
      // An earlier view's arrivals, perhaps still half faded in, leave from the shade they had reached.
      this.classList.remove("arriving", "arrived");
      this.classList.add("leaving");
    });
    const added = group.selectAll(null).data(old.enter().data()).enter().append(tag).nodes();
    const el = new Map([...old.nodes(), ...added].map((e) => [e.__data__.id, e]));
    return { all: d3.selectAll(data.map((n) => el.get(n.id))), added };
  };

  // The hover fade would otherwise chase every frame of this move.
  world.classed("moving", true).classed("quiet", false);
  rotation.moving = true;
  // A branch is read level: the first family across the top, names above or below
  // their hubs. So the turn unwinds on the way in, the short way round.
  const turned = spin > Math.PI ? spin - 2 * Math.PI : spin;
  if (!whole && turned) {
    if (still) setSpin(0);
    else steps.push((t) => setSpin(turned * (1 - t)));
  }
  const settle = () => {
    if (!current()) return;
    mover = null;
    rotation.moving = false;
    rest();
    if (state.root !== root) return;
    world.classed("moving", false);
    world.selectAll(".arriving, .arrived").classed("arriving", false).classed("arrived", false);
    // Lines cross, so which lies on top shows. Projects do not, and moving one could lose a click on it.
    allLines.each(function () { moveInto(lines, this); }).order();
    lines.selectAll(".passing").remove();
    thin(scaleNow, true);
  };
  relations.selectAll("path").remove();
  const hubWas = hub.style("display") === "none" ? 0 : Number(hub.style("opacity"));
  const fadeHub = (t) => hub.style("opacity", mix(hubWas, whole ? 1 : 0, t)).style("display", t === 1 && !whole ? "none" : null);
  if (still) fadeHub(1);
  else if (whole || hubWas) steps.push(fadeHub);

  const { all: allLines, added: addedLines } = match(lines, newLines, ".branch", shown, "path");
  const lineEnter = new Set(addedLines);
  if (still) allLines.order();
  allLines
    .each(function () { this._back = this.classList.contains("gone"); })
    .attr("class", (n) => `branch ${n._ink}`)
    .attr("stroke-width", (n) => (n._leaf ? 0.7 + rankOf(n) * 0.9 : 1.6) * (whole ? 1 : 1.25))
    .each(function (n) {
      const line = d3.select(this);
      // Switched back on in the key, or never yet seen: it arrives where it now belongs, like anything new.
      if ((this._back || was.newLines.has(n.id)) && !isHiddenKind(n)) lineEnter.add(this);
      const old = !still && !lineEnter.has(this) && !isHiddenKind(n) && was.get(n.id)?.line;
      // A line to a different parent is a different line: morphing one into the other drags it across the map.
      if (!old || old.parent !== n._parent) {
        return placeBranch(line, branch(n), old || lineEnter.has(this) ? (l) => arrive(l, newLines) : null);
      }
      const path = branchTween(n, old, lineOf(n));
      // Read by pose() if the next view is asked for before this one starts to move.
      n._lineNow = old;
      steps.push((t) => this.setAttribute("d", curve(path(t))));
    });

  /** Is anything in view being switched off? It fades out by itself, and that is waited for too. */
  let hiding = false;
  const { all: allNodes, added: addedNodes } = match(things, newThings, ".node", whole ? shown : [root, ...shown], "g");
  d3.selectAll(addedNodes).call(interactive);
  const nodeEnter = new Set(addedNodes);
  // The centre lies under the names around it.
  if (still) allNodes.order();
  else if (!whole && !nodeEnter.has(allNodes.node())) things.node().prepend(allNodes.node());
  allNodes
    .each(function () { this._back = this.classList.contains("gone"); })
    .attr("class", (n) => `node ${n._ink ?? ""} ${n.type} ${n._leaf && n !== root ? "" : "inner"}`)
    .each(function (n) {
      if (was.newNodes.has(n.id)) nodeEnter.add(this);
      // Arrivals are out of sight until the move is nearly over: they are drawn below, a few per frame.
      // What stays in sight is redrawn just before the move.
      if (still || (!nodeEnter.has(this) && (this._back || isHiddenKind(n) || !was.has(n.id)))) drawNode.call(this, n);
    })
    .each(function (n) {
      const node = d3.select(this);
      const back = this._back && !isHiddenKind(n);
      if (!this._back && isHiddenKind(n)) hiding = true;
      // Nothing to watch move when it is switched off: it only has to be in place when it comes back.
      const old = !still && !back && !nodeEnter.has(this) && !isHiddenKind(n) && was.get(n.id);
      if (!old) {
        node.attr("transform", seat(n));
        return back || nodeEnter.has(this) ? arrive(node, newThings) : node.attr("opacity", 1);
      }
      const path = travel(n, old);
      const before = this.querySelector("text.name");
      const seen = before && !before.matches(".small, .coming, .going");
      const stays = n._leaf && n !== root && legible(n);
      if (seen && !stays) before.classList.add("going");
      if ((seen && !stays) || (versions && before?.querySelector(".version"))) hiding = true;
      n._now = { angle: old.angle, radius: old.radius, size: old.size || null };
      let name;
      redraw.push(() => {
        drawNode.call(this, n);
        name = this.querySelector("text.name");
        if (name && stays && !seen) name.classList.add("coming");
        // Freshly drawn at its new size, it has to look as it did until the move starts.
        step(0);
      });
      const step = (t) => {
        const now = path(t);
        // A move interrupted by the next one starts from where things are, not where they were going.
        n._now = t < 1 ? now : undefined;
        // Growing a name by its font size would make the browser set the type again on every frame.
        if (name) orient(name, n, now.angle, now.size ? now.size / labelSize(n) : 1);
        this.setAttribute("transform", seat(n, now.angle, now.radius, now.scale));
      };
      steps.push(step);
    });

  applyFilter();
  applyTime();
  svg.interrupt();
  if (still) {
    world.classed("unversioned", false);
    svg.call(zoom.transform, camera);
    return settle();
  }
  mover = { waiting: true, camera, stop() { this.halt?.(); } };
  world.classed("unversioned", versions);

  const appear = () => {
    if (appeared) return;
    appeared = performance.now();
    for (const el of arriving) el.classList.replace("arriving", "arrived");
    world.classed("unversioned", false).selectAll(".coming").classed("coming", false);
  };
  let appeared = 0;
  const start = () => {
    mover.waiting = false;
    mover.view = flight(mover.camera);
    mover.halt = play(
      time,
      (t) => {
        const eased = d3.easeSinInOut(t);
        for (const step of steps) step(eased);
        if (mover.view) svg.call(zoom.transform, mover.view(eased));
        if (t >= ARRIVE_AT) appear();
      },
      // Tidying up makes the browser lay things out again, so it waits until nothing is moving or fading.
      () => setTimeout(settle, Math.max(0, appeared + ARRIVE_MS + 50 - performance.now())),
    );
  };

  const pending = [...nodeEnter];
  const began = performance.now();
  const leaving = world.selectAll(".leaving");
  const gone = began + (leaving.empty() && !hiding ? 0 : LEAVE_MS + 20);
  let calm = 0;
  const prepare = () => {
    if (!current()) return;
    const now = performance.now();
    if (pending.length) {
      const stop = now > began + BUILD_LIMIT_MS ? Infinity : now + BUILD_MS;
      while (pending.length && performance.now() < stop) {
        const el = pending.shift();
        drawNode.call(el, el.__data__);
      }
    } else if (now >= gone) {
      if (!calm) {
        leaving.remove();
        for (const again of redraw) again();
        applyTime();
        thin(scaleNow, true);
      }
      // One whole frame with nothing to do: all of it has been laid out and painted.
      if (calm++ === 2) return start();
    }
    requestAnimationFrame(prepare);
  };
  requestAnimationFrame(prepare);
}

/** The camera's way from where it is to `to`, as d3's own zoom transition would take it. */
function flight(to) {
  const [[x0, y0], [x1, y1]] = zoom.extent()();
  const centre = [(x0 + x1) / 2, (y0 + y1) / 2];
  const size = Math.max(x1 - x0, y1 - y0);
  const from = d3.zoomTransform(svg.node());
  const at = d3.interpolateZoom([...from.invert(centre), size / from.k], [...to.invert(centre), size / to.k]);
  return (t) => {
    if (t === 1) return to;
    const [x, y, w] = at(t);
    const k = size / w;
    return d3.zoomIdentity.translate(centre[0] - x * k, centre[1] - y * k).scale(k);
  };
}

function drawNode(n) {
  const g = d3.select(this);
  g.selectAll("*").remove();
  if (n._leaf && n !== state.root) {
    g.append("path")
      .attr("class", "mark")
      .attr("fill-rule", "evenodd")
      .attr("d", mark(n.type, (isWhole() ? 3 : 4) + rankOf(n) * 4));
    const name = g
      .append("text")
      .attr("class", "name")
      .attr("data-size", labelSize(n))
      .attr("font-size", labelSize(n))
      .attr("dy", "0.34em")
      .attr("font-weight", 400 + Math.round(rankOf(n) * 300));
    orient(name.node(), n, n._angle);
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

/**
 * Turn a rim name to lie along `angle`, reading outward on both sides of the map.
 * A name that crosses from one side to the other is laid out again the other
 * way round; otherwise only its rotation changes, so this is cheap to call on
 * every frame of a move.
 */
function orient(text, n, angle, scale = 1) {
  const flip = Math.cos(angle + spin) < -1e-6;
  if (text._flip !== flip) {
    text._flip = flip;
    const name = d3.select(text).attr("x", flip ? -13 : 13).attr("text-anchor", flip ? "end" : "start");
    name.selectAll("tspan").remove();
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
  }
  // Scaled about the end nearest its mark, so the gap between the two stays as it is.
  const sized = Math.abs(scale - 1) > 1e-3 ? ` translate(${((flip ? -13 : 13) * (1 - scale)).toFixed(2)}) scale(${scale.toFixed(4)})` : "";
  text.setAttribute("transform", `rotate(${((angle * 180) / Math.PI + (flip ? 180 : 0)).toFixed(2)})${sized}`);
}

// ---- level of detail -----------------------------------------------------------

/** A name smaller than this on screen is a smudge, not a label. */
const LEGIBLE_PX = 8.5;
/** The size the best-known names are allowed to shrink to, and how many of them there are. */
const FAINT_PX = 6;
const KEEP_NAMES = 24;
let scaleNow = 1;
let thinnedAt = 0;
/** The zoom a change of view is on its way to. Names are chosen for that one from the start. */
let headed = 1;

/** Which names can be read at zoom `k`, as a test for one project of the view being laid out. */
function legibleAt(k) {
  if (!isWhole()) return () => true;
  const sizes = shown.filter((n) => n._leaf && !isHiddenKind(n)).map(labelSize).sort((a, b) => b - a);
  const leading = sizes[Math.min(KEEP_NAMES, sizes.length) - 1] ?? Infinity;
  return (n) => labelSize(n) * k >= (labelSize(n) >= leading ? FAINT_PX : LEGIBLE_PX);
}

/**
 * Show only the names that can be read at this zoom. Size already follows rank,
 * so the well-known projects are the ones that stay, and the rest appear as the
 * reader moves in. A hidden name still shows for the node being pointed at or
 * selected, and its mark never goes away. Only the whole map is thinned.
 */
function thin(k = scaleNow, force = false) {
  scaleNow = k;
  // On the way to another view, names are settled by where it ends, not by every zoom it passes through.
  if (mover?.view || mover?.waiting) k = headed;
  // Zooming calls this on every frame. Names only change when the scale has moved
  // by a few percent, so the rest of the frames have nothing to do.
  if (!force && thinnedAt && Math.abs(k / thinnedAt - 1) < 0.04) return;
  thinnedAt = k;
  let hidden = 0;
  // On a small window almost nothing clears the bar, and a map with no names says
  // nothing: the best-known projects stay down to a smaller size.
  // Kinds switched off under Marks are not competing for attention.
  // One on its way out stays as it was: showing it now would mean setting its type only to remove it.
  const names = world.selectAll(".node:not(.gone):not(.leaving *) text.name");
  const sizes = names.nodes().map((t) => Number(t.dataset.size)).sort((a, b) => b - a);
  const leading = sizes[Math.min(KEEP_NAMES, sizes.length) - 1] ?? Infinity;
  names.each(function () {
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

/** The part of the stage the panel leaves uncovered, and how much of its top the tabs take. */
function uncovered() {
  let { clientWidth: w, clientHeight: h } = svg.node();
  const top = isWhole() && w > 800 ? 0 : $("tabs").offsetHeight; // the whole map clears the tabs by itself
  const panel = $("panel").getBoundingClientRect(); // all zeros while hidden
  if (panel.width < w) w -= panel.width; // beside the map
  else if (!MAP_IN_PAGE) h -= panel.height; // over the bottom of it, on a phone
  // In a page the panel covers the foot of the window, and the map is brought to its head (openPanel).
  else h = Math.max(top + 120, Math.min(h, innerHeight - panel.height));
  return { w, h, top };
}

/** Centre a box of the map in that part. */
function frame(box, maxScale = Infinity) {
  const { w, h, top } = uncovered();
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
    // Enlarged names are also the heavier ones, and run a little wider per letter.
    const letters = shortName(n).length * labelSize(n) * (grow > 1 ? 0.57 : 0.5) + (isWhole() ? 0 : versionOf(n).length * 7 + 8);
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
  isWhole() && narrow()
    ? frame(HUBS, 1.4)
    : frame(around([...shown.filter((n) => !isHiddenKind(n)), ...(isWhole() ? [] : [state.root])]), 1.4);

/** Move the camera. A view about to change takes it along, so that both arrive together. */
function moveTo(transform, time = 650) {
  if (mover?.waiting) {
    mover.camera = transform;
    headed = transform.k;
    return;
  }
  if (mover) mover.view = null;
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  svg.transition().duration(still ? 0 : time).ease(d3.easeCubicInOut).call(zoom.transform, transform);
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
  const [x, y] = xy(n._angle + spin, n._radius);
  moveTo(frame({ x: x - 190, y: y - 190, width: 380, height: 380 }, 1.6));
}

// ---- interaction ---------------------------------------------------------------

/** Keep the active node, everything it touches and its path to the centre in ink. */
function light() {
  const active = state.hover ?? state.selected;
  // In a branch the centre relates to everything, so lighting it would say nothing.
  const on = Boolean(active) && alive(active, state.until) && active._radius !== undefined && (isWhole() || active !== state.root);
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
    if (!linkAlive(active, other, state.until)) continue;
    if (other._radius === undefined || isHiddenKind(other) || active._parent === other.id || other._parent === active.id) continue;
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
      enter(n, { focusTab: true });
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
  if (MAP_IN_PAGE) bringIntoView();
  panel.querySelector(".close").addEventListener("click", () => select(null));
  for (const a of panel.querySelectorAll("[data-node]")) {
    a.addEventListener("click", (ev) => {
      ev.preventDefault();
      select(byId.get(a.dataset.node), { focus: true });
    });
  }
}

/** The page may have been scrolled past the start of the panel or, on a phone, past the map it covers. */
function bringIntoView() {
  const el = narrow() ? svg.node() : $("panel");
  const top = el.getBoundingClientRect().top;
  if (narrow() ? Math.abs(top) < 2 : top >= 0) return;
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  el.scrollIntoView({ block: "start", behavior: still ? "auto" : "smooth" });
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
  if (webUrl(n.homepage) && n.homepage !== n.url) {
    out.push(`<p class="try"><a href="${esc(n.homepage)}" target="_blank" rel="noopener">Try it: ${esc(n.homepage.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, ""))}</a></p>`);
  }
  if (webUrl(n.url)) {
    out.push(`<p><a href="${esc(n.url)}" target="_blank" rel="noopener">${esc(n.url.replace(/^https?:\/\//, ""))}</a></p>`);
  }
  if (!["nut", "spec", "org", "mint_instance"].includes(n.type)) {
    out.push(`<p><a href="${link.project(n.id)}">Status page and badge</a></p>`);
  }
  if (n.platforms?.length) {
    out.push(`<p class="tags">${n.platforms.map((p) => `<span>${PLATFORMS[p] ?? esc(p)}</span>`).join("")}</p>`);
  }
  if (n.description && n.type !== "nut") out.push(`<p>${esc(n.description)}</p>`);

  const scan = (n.sources ?? []).find((s) => s.kind === "source-scan");
  const fork = edges.find((e) => e.type === "fork_of" && e.from === n.id);
  if (n.linkage === "own_implementation") {
    const where = webUrl(scan?.url) ? `, in <a href="${esc(scan.url)}" target="_blank" rel="noopener">${esc(scan.ref)}</a>` : "";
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
    ["Downloads last month", m.downloads?.toLocaleString("en-GB")],
    ["Last commit", m.last_commit && ago(m.last_commit)],
    ["Last release", m.last_release && ago(m.last_release)],
    ["Recommended on Nostr by", m.recommenders],
    ["Network", n.network],
    ["Units", n.units?.length && n.units.join(", ")],
    ["Online, last 30 days", m.uptime !== undefined && `${Math.round(m.uptime * 1000) / 10}%`],
  ].filter(([, v]) => v);
  if (facts.length) {
    out.push(`<dl>${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>`);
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
      (t) => `<a href="?node=${encodeURIComponent(t.id)}" data-node="${esc(t.id)}" title="${esc(t.name)}">${esc(t.id.slice(4))}</a>`,
    );
    out.push(`<h2>Implements ${nuts.length} NUT${nuts.length > 1 ? "s" : ""}</h2><p class="nuts">${numerals.join(" ")}</p>`);
  }

  const by = edges.filter((e) => e.type === "depends_on" && e.to === n.id);
  if (by.length) {
    const risk = { behind_major: 0, behind_minor: 1, behind_patch: 1.5, unknown: 2, ahead: 3, up_to_date: 4 };
    const behind = by.filter((e) => e.lag === "behind_major").length;
    by.sort((a, b) => Number(visible.has(b.from)) - Number(visible.has(a.from)) || risk[a.lag] - risk[b.lag]);
    out.push(
      `<h2>${by.length === 1 ? "1 project depends" : `${by.length} projects depend`} on it</h2>`,
      `<p>${behind ? `${behind} of them ${behind > 1 ? "are" : "is"} a breaking release behind. ` : ""}<a href="${link.impact(n.id)}">See who a release would reach</a></p>`,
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
  // Every live mint has the mint line and nothing else does, so its line and its mark are one switch.
  const line = (ink, text) =>
    `<li><button type="button" aria-pressed="true" data-ink="${ink}" data-hides="${ink === "mint" ? "mint_instance" : ink}" title="Show or hide"><svg class="line" viewBox="0 0 34 12" aria-hidden="true"><path class="branch ${ink}" d="M1 10C12 10 18 2 33 2" /></svg>${text}<span></span></button></li>`;
  const kind = (t) =>
    `<li><button type="button" aria-pressed="true" data-kind="${t}" data-hides="${t}" title="Show or hide"><svg viewBox="-8 -8 16 16" aria-hidden="true"><path fill-rule="evenodd" d="${mark(t, 5.5)}" /></svg>${KINDS[t]}<span></span></button></li>`;
  // On a phone the key is folded away until asked for; beside the map it is always open.
  const phone = matchMedia("(max-width: 800px)");
  $("key").innerHTML =
    `<details${phone.matches ? "" : " open"}><summary>Key: what the lines and marks mean</summary>` +
    `<h2>Lines</h2><ul>${line("current", "On the current major")}${line("behind", "Breaking release behind")}${line("unknown", "Version unknown")}${line("mint", "Live mint")}${line("plain", "Other links")}</ul>` +
    `<h2>Marks</h2><ul>${RIM_KINDS.map(kind).join("")}</ul>` +
    `<p>Larger names are more popular and more active. Click a rosette to step inside it.</p>` +
    `<p id="zoomhint" hidden>Smaller names appear as you zoom in.</p></details>`;
  phone.addEventListener("change", () => ($("key").querySelector("details").open = !phone.matches));
  const buttons = [...$("key").querySelectorAll("button")];
  for (const b of buttons) {
    b.addEventListener("click", () => {
      const what = b.dataset.hides;
      if (!state.hidden.delete(what)) state.hidden.add(what);
      for (const x of buttons) x.setAttribute("aria-pressed", String(!state.hidden.has(x.dataset.hides)));
      refilter();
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

/** Fade out what did not exist yet. A link needs both of its ends. */
function applyTime() {
  // What is leaving a view has no place in the new one to judge it by, and is fading out as it is.
  world?.selectAll(".node:not(.leaving *)").classed("unborn", (n) => !alive(n, state.until));
  world?.selectAll(".branch:not(.leaving *)").classed("unborn", (n) => !linkAlive(n, byId.get(n._parent), state.until));
  // Recompute non-tree links as well when a selected endpoint changes visibility.
  if (state.root && (state.selected || state.hover)) light();
  const out = $("asof");
  if (!out) return;
  const projects = state.root && !isWhole() ? [state.root, ...shown] : shown;
  const count = projectCount(projects, state.until, isHiddenKind);
  const when = state.until
    ? new Date(`${state.until}-15T00:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" })
    : "Today";
  out.textContent = `${when} · ${count} project${count === 1 ? "" : "s"}${state.until ? " of today's, by when each began" : ""}`;
}

function applyFilter() {
  world.selectAll(".node, .branch").classed("gone", isHiddenKind);
}

/** A kind or a line type was switched on or off: give its room to the others, or take it back, in one move. */
function refilter() {
  if (!state.root) return;
  const was = pose();
  layout();
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  draw(was, still ? 0 : FILTER_MS);
}
const FILTER_MS = 700;

/** The key counts what is in view, so it describes the branch you are in. */
function refreshKey() {
  for (const b of $("key").querySelectorAll("[data-hides]")) {
    const { ink, kind } = b.dataset;
    const count = shown.filter((n) => (ink ? n._ink === ink : n._leaf && n.type === kind)).length;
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
