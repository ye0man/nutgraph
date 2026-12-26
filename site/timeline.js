/** Cashu's first code; repos older than this were something else before they did Cashu. */
const EPOCH = "2022-09";

/** The month a project's repo was created, "2024-03". Undated things have always been there. */
const bornIn = (n) => (n.created_at ?? n.metrics?.created_at ?? "").slice(0, 7);

/**
 * Is this on the map as of the chosen month? Mints carry no start date, so they
 * are only shown for today rather than guessed at.
 */
export function alive(n, until) {
  if (!until) return true;
  if (n.type === "mint_instance") return false;
  return bornIn(n) <= until;
}

export function linkAlive(child, parent, until) {
  return Boolean(child && parent && alive(child, until) && alive(parent, until));
}

export function projectCount(nodes, until, hidden) {
  return nodes.filter((n) => !["mint_instance", "spec", "nut", "org"].includes(n.type) &&
    !(n._leaf && hidden.has(n.type)) && alive(n, until)).length;
}

export function wireTime($, change) {
  const months = [];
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
  let timer;
  const stop = () => {
    clearInterval(timer);
    timer = undefined;
    play.textContent = "Play";
  };
  const show = (i, record = true) => {
    slider.value = String(i);
    // The last step is today, with nothing hidden.
    const until = i >= months.length - 1 ? null : months[i];
    slider.setAttribute("aria-valuetext", until ?? "today");
    change(until, record);
  };
  slider.addEventListener("input", () => {
    stop();
    show(Number(slider.value));
  });
  play.addEventListener("click", () => {
    if (timer) {
      stop();
      return show(Number(slider.value));
    }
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
  const restore = () => {
    stop();
    const index = months.indexOf(new URLSearchParams(location.search).get("until"));
    show(index >= 0 ? index : months.length - 1, false);
  };
  // Register before the map restores its selection and updates the URL.
  addEventListener("popstate", restore);
  restore();
}
