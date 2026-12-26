import { esc, showFreshness } from "./common.js";

const $ = (id) => document.getElementById(id);
const pct = (share) => `${Math.round(share * 100)}%`;
const mintLink = (m) => `<a href="./?node=${encodeURIComponent(m.id)}">${esc(m.name)}</a>`;

fetch("./data/compat.json")
  .then((r) => {
    if (!r.ok) throw new Error(`compat.json ${r.status}`);
    return r.json();
  })
  .then((report) => {
    showFreshness($("stats"), report.generated_at);
    render(report);
    $("boot").remove();
    $("compat").hidden = false;
    // Each change has its own link, and opens when arrived at by one.
    const target = location.hash && document.getElementById(location.hash.slice(1));
    if (target) {
      target.open = true;
      target.scrollIntoView();
    }
  })
  .catch((err) => {
    $("boot").classList.add("error");
    $("boot").textContent = `Could not load coverage: ${err.message}. If you are running locally, run npm run changes first.`;
  });

function render(report) {
  const { guideline } = report;
  $("summary").innerHTML =
    `For each protocol change, the share of the <strong>${report.mints}</strong> live mints running a release that has it. ` +
    `Look for <strong>${pct(guideline.share)}</strong> coverage among judged mints for <strong>${guideline.days} consecutive days</strong> and maintainer confirmation of the release versions.`;
  $("rows").innerHTML = report.changes.length
    ? report.changes.map((c) => row(c, report)).join("")
    : `<p class="empty">No protocol changes are catalogued yet.</p>`;
}

function row(c, report) {
  const judged = c.counts.has + c.counts.lacks;
  const share = c.share ?? 0;
  const impl = (id) => report.implementations.find((i) => i.id === id)?.name ?? id;
  const since = Object.entries(c.since ?? {}).map(([id, s]) => {
    const text = `${esc(impl(id))} ${esc(s.version)}`;
    return s.evidence ? `<a href="${esc(s.evidence)}" target="_blank" rel="noopener">${text}</a>` : text;
  });
  return `<details id="${esc(c.id)}" class="${c.safe ? "safe" : ""}">
    <summary>
      <span class="what"><b>${esc(c.title)}</b><small>${(c.nuts ?? []).map(esc).join(", ")}${since.length ? ` · since ${since.join(", ")}` : ""}</small></span>
      <span class="share"><b>${judged ? pct(share) : "?"}</b><small>${c.counts.has} of ${judged} mints</small></span>
      <span class="bar" role="img" aria-label="${c.counts.has} have it, ${c.counts.lacks} do not, ${c.counts.unknown} can't tell">
        ${segment("has", c.counts.has, c.counts.total)}${segment("lacks", c.counts.lacks, c.counts.total)}${segment("unknown", c.counts.unknown, c.counts.total)}
      </span>
      <span class="verdict">${verdict(c, report.guideline)}</span>
    </summary>
    <div class="body">
      ${c.summary ? `<p>${esc(c.summary)}</p>` : ""}
      ${c.lets_you_drop ? `<p><b>What you could drop:</b> ${esc(c.lets_you_drop)}</p>` : ""}
      ${c.confirmed ? "" : `<p class="aside">The versions were read from the pull requests and release tags linked above. No maintainer has confirmed them yet.</p>`}
      ${c.spec ? `<p><a href="${esc(c.spec)}" target="_blank" rel="noopener">Spec change</a></p>` : ""}
      ${trend(c, report.guideline)}
      ${mints(`${c.counts.lacks} ${c.counts.lacks === 1 ? "mint does" : "mints do"} not have it yet`, c.lacks, (m) => `${esc(m.software ?? "")} ${esc(m.version ?? "")}`)}
      ${mints(`${c.counts.unknown} can't be judged`, c.unknown, (m) => esc(m.reason ?? ""))}
    </div>
  </details>`;
}

const segment = (kind, n, total) => (n ? `<i class="${kind}" style="flex:${n / total}"></i>` : "");

function verdict(c, guideline) {
  if (c.safe && c.confirmed) return `Safe to drop <small>at or above ${pct(guideline.share)} since ${day(c.above_since)}</small>`;
  if (c.threshold_met || c.safe) return "Threshold met <small>Awaiting maintainer confirmation</small>";
  if (c.above_since) {
    const left = Math.max(1, Math.ceil(guideline.days - (Date.now() - Date.parse(c.above_since)) / 86400000));
    return `Nearly <small>above ${pct(guideline.share)} since ${day(c.above_since)}; ${left} more day${left === 1 ? "" : "s"} to go</small>`;
  }
  return `Not yet <small>below ${pct(guideline.share)}</small>`;
}

function mints(title, list, detail) {
  if (!list.length) return "";
  return `<h2>${title}</h2><ul>${list.map((m) => `<li>${mintLink(m)}<span>${detail(m)}</span></li>`).join("")}</ul>`;
}

/** Share of judged mints over time, with the guideline as a dashed line. */
function trend(c, guideline) {
  const points = c.history.filter((h) => h.judged);
  if (points.length < 2) return "";
  const W = 560;
  const H = 110;
  const x = (i) => (i / (points.length - 1)) * W;
  const y = (share) => H - share * H;
  const line = points.map((h, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(h.has / h.judged).toFixed(1)}`).join("");
  const first = points[0];
  const last = points.at(-1);
  return `<figure>
    <svg viewBox="-4 -6 ${W + 8} ${H + 12}" role="img" aria-label="Share of mints with this change, from ${pct(first.has / first.judged)} on ${day(first.date)} to ${pct(last.has / last.judged)} on ${day(last.date)}">
      <line class="rule" x1="0" x2="${W}" y1="${y(guideline.share)}" y2="${y(guideline.share)}" />
      <path class="curve" d="${line}" />
    </svg>
    <figcaption>${day(first.date)}: ${pct(first.has / first.judged)} <span>to</span> ${day(last.date)}: ${pct(last.has / last.judged)}. Dashed line: ${pct(guideline.share)}.</figcaption>
  </figure>`;
}

function day(date) {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
}
