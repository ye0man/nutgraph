/**
 * Everything the views need to know about the site they are shown on: where the
 * data is, how to link from one view to another, and how the map shares its
 * page. jakedat.com shows the same views and has its own copy of this file;
 * every other module is taken from here unchanged. Nothing outside this file
 * may name a page or a data file.
 */

/** The published data. Written as plain fetches so that a deploy can version the addresses. */
export const load = {
  graph: () => fetch("./graph.json"),
  impact: () => fetch("./data/impact.json"),
  compat: () => fetch("./data/compat.json"),
  changes: () => fetch("./data/changes.json"),
};
/** Any other published file, such as a badge. */
export const file = (path) => `./${path}`;

export const link = {
  /** The map, open at one project. */
  map: (id) => `./?node=${encodeURIComponent(id)}`,
  list: () => "./list.html",
  impact: (id) => `./impact.html?lib=${encodeURIComponent(id)}`,
  project: (id) => `./project.html?id=${encodeURIComponent(id)}`,
};
/** How a project's page is written out for someone to type. */
export const PROJECT_ADDRESS = "project.html?id=owner/repo";
/** Where a badge copied from the status page leads, seen from that page. */
export const BADGE_LEADS = "here";

/** How the build schedule is put into words. */
export const BUILT = { adjective: "nightly", often: "every night" };

export const pageTitle = (name) => `nutgraph: ${name}`;
/** What to try when the data does not load. `script` rebuilds it for someone running the site locally. */
export const retry = (script) => `If you are running locally, run npm run ${script} first.`;

/**
 * Does the map share a page that scrolls? Here it fills the window, so the wheel
 * and one finger move the map. In a page they scroll the page instead: Ctrl or
 * Command with the wheel zooms, and two fingers move the map.
 */
export const MAP_IN_PAGE = false;
