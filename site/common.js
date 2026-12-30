import { BUILT } from "./host.js";

/** What each node type is called on the site. */
export const KINDS = {
  wallet: "Wallet",
  app: "App",
  mint_instance: "Mint",
  mint_software: "Mint software",
  library: "Library",
  binding: "Language binding",
  tool: "Tool",
  core_lib: "Core library",
  nut: "NUT",
  spec: "Spec",
  org: "Organization",
};

export const PLATFORMS = { ios: "iOS", android: "Android", web: "Web", desktop: "Desktop", cli: "Command line", extension: "Browser extension" };

export function esc(s) {
  return String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
}

/** Only web addresses from the data may become links. Returns "" for anything else. */
export const webUrl = (s) => (/^https?:\/\//i.test(s) ? s : "");

export function ago(iso) {
  const d = (Date.now() - Date.parse(iso)) / 86400000;
  if (d < 1) return "today";
  if (d < 30) return `${Math.round(d)}d ago`;
  if (d < 365) return `${Math.round(d / 30)}mo ago`;
  return `${Math.round(d / 365)}y ago`;
}

/** Builds are nightly, so anything older than three days means the job is failing. */
export function showFreshness(el, generatedAt, prefix = "") {
  const stale = (Date.now() - Date.parse(generatedAt)) / 86400000 > 3;
  el.textContent = `${prefix}updated ${ago(generatedAt)}${stale ? ` (${BUILT.adjective} build is behind)` : ""}`;
  el.classList.toggle("stale", stale);
}

/** A directory can list a mint that did not answer this build. */
export function liveMintCount(nodes) {
  return nodes.filter((n) => n.type === "mint_instance" && n.sources?.some((s) => s.kind === "mint-probe")).length;
}
