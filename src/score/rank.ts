import type { Node } from "../schema.js";
import {
  APP_INTEGRATION_WEIGHT,
  COMMIT_WINDOW_DAYS,
  DESCRIBED_FOCUS,
  FEATURE_FOCUS,
  FRESHNESS_KEYS,
  type MetricWeights,
  PENALTIES,
  POPULARITY_KEYS,
  RELEASE_WINDOW_DAYS,
  RINGS,
  WEIGHTS,
} from "./profiles.js";

const MIN_COHORT = 10;

function daysSince(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return undefined;
  return (Date.now() - t) / 86_400_000;
}

function recency(days: number | undefined, windowDays: number): number | undefined {
  if (days === undefined) return undefined;
  return Math.max(0, Math.min(1, 1 - days / windowDays));
}

const STRUCTURAL = new Set<Node["type"]>(["spec", "nut", "core_lib", "binding", "mint_software", "mint_instance"]);
const CASHU_NAME = /cashu|ecash|nuts?|mint/i;
/** awesome-cashu sections that list Cashu-first projects; its other wallet sections are "X with Cashu support". */
const CASHU_SECTION = /^(Wallets|Mints|Libraries|Tools)( \/|$)/;

const CASHU_TOPIC = /^(cashu|ecash|e-cash|cashu-.+|.+-cashu|nuts?|chaumian-ecash|nutzaps?)$/;
const CASHU_WORD = /\b(cashu|e-?cash|nutzaps?|NUT-\d\d)\b/i;
const PAYMENT_TAGS = new Set(["ai-payments", "http-402", "lightning-address", "redeem", "locked-tokens"]);

/**
 * How much of a project is about Cashu, from 1 (it is a Cashu project) down to
 * FEATURE_FOCUS (Cashu is one feature of something larger and nothing about it
 * says otherwise). Each step down is a weaker kind of evidence:
 *
 *   1.0   it is part of the protocol's own stack, or its name, its repo's name
 *         or the topics its owner chose say Cashu, or awesome-cashu files it
 *         under a Cashu-first section, or it carries its own NUT-00 code
 *   0.85  its description or an app topic names Cashu or ecash
 *   0.7   none of the above (FEATURE_FOCUS)
 */
export function cashuFocus(n: Node): number {
  if (STRUCTURAL.has(n.type) || n.tags.includes("facet")) return 1;
  const names = [n.name, ...n.repos.map((r) => r.split("/")[1] ?? "")];
  const tagged = (n.topics ?? []).some((t) => CASHU_TOPIC.test(t));
  const described = CASHU_WORD.test(n.description ?? "");
  if (n.type === "app") {
    // A social client can advertise Cashu among many other integrations. Require
    // a payment-specific category to treat its topic as primary evidence.
    if (names.some((name) => /cashu|e-?cash/i.test(name))) return 1;
    if ((described || tagged) && names.some((name) => /nut|mint/i.test(name))) return 1;
    if (tagged && n.tags.some((tag) => PAYMENT_TAGS.has(tag))) return 1;
  } else if (tagged || names.some((name) => CASHU_NAME.test(name))) return 1;
  if (CASHU_SECTION.test(n.category ?? "")) return 1;
  if (n.linkage === "own_implementation" && n.type !== "app") return 1;
  if (described || tagged) return DESCRIBED_FOCUS;
  return FEATURE_FOCUS;
}

interface RawMetrics extends Partial<Record<keyof MetricWeights, number>> {}

function rawMetrics(n: Node): RawMetrics {
  const m = n.metrics;
  const rm: RawMetrics = {};
  if (m.stars !== undefined) rm.stars = m.stars;
  if (m.contributors !== undefined) rm.contributors = m.contributors;
  if (m.forks !== undefined) rm.forks = m.forks;
  if (m.downloads !== undefined) rm.downloads = m.downloads;
  const commit = recency(daysSince(m.last_commit), COMMIT_WINDOW_DAYS);
  if (commit !== undefined) rm.commitRecency = commit;
  const release = recency(daysSince(m.last_release), RELEASE_WINDOW_DAYS);
  if (release !== undefined) rm.releaseRecency = release;
  return rm;
}

function percentile(value: number, sorted: number[]): number {
  const n = sorted.length;
  if (n <= 1) return 0.5;
  let below = 0;
  for (const v of sorted) if (v < value) below++;
  return below / (n - 1);
}

function weighted(rm: RawMetrics, pcts: RawMetrics, keys: Array<keyof MetricWeights>): number | undefined {
  let sum = 0;
  let wsum = 0;
  for (const k of keys) {
    if (rm[k] === undefined || pcts[k] === undefined) continue;
    const w = WEIGHTS[k];
    sum += w * pcts[k]!;
    wsum += w;
  }
  return wsum > 0 ? sum / wsum : undefined;
}

/**
 * Compute popularity/freshness/rank and assign discrete orbit rings.
 * Mutates node.scores in place.
 */
export function computeScores(nodes: Node[]): void {
  const raws = new Map<string, RawMetrics>();
  for (const n of nodes) raws.set(n.id, rawMetrics(n));

  // Cohorts: score within a type when there are enough peers, else together.
  const typeCounts = new Map<string, number>();
  for (const n of nodes) typeCounts.set(n.type, (typeCounts.get(n.type) ?? 0) + 1);
  const cohortOf = (n: Node): string =>
    (typeCounts.get(n.type) ?? 0) >= MIN_COHORT ? n.type : "code";
  const cohorts = new Map<string, string[]>();
  for (const n of nodes) {
    const c = cohortOf(n);
    (cohorts.get(c) ?? cohorts.set(c, []).get(c)!).push(n.id);
  }

  // Percentile of each metric within the node's cohort.
  const pcts = new Map<string, RawMetrics>();
  for (const ids of cohorts.values()) {
    const keys: Array<keyof MetricWeights> = [
      "stars",
      "contributors",
      "forks",
      "downloads",
      "commitRecency",
      "releaseRecency",
    ];
    const sorted: Partial<Record<keyof MetricWeights, number[]>> = {};
    for (const k of keys) {
      sorted[k] = ids
        .map((id) => raws.get(id)?.[k])
        .filter((v): v is number => v !== undefined)
        .sort((a, b) => a - b);
    }
    for (const id of ids) {
      const rm = raws.get(id) ?? {};
      const p: RawMetrics = {};
      for (const k of keys) {
        const v = rm[k];
        if (v !== undefined && sorted[k] && sorted[k]!.length) {
          p[k] = percentile(v, sorted[k]!);
        }
      }
      pcts.set(id, p);
    }
  }

  for (const n of nodes) {
    const rm = raws.get(n.id) ?? {};
    const p = pcts.get(n.id) ?? {};
    const focus = cashuFocus(n);
    n.scores.focus = focus;
    if (Object.keys(rm).length === 0) continue;

    const popularity = weighted(rm, p, POPULARITY_KEYS);
    const freshness = weighted(rm, p, FRESHNESS_KEYS);
    const rankRaw = weighted(
      rm,
      p,
      ["stars", "contributors", "forks", "downloads", "commitRecency", "releaseRecency"],
    );

    let rank: number | undefined;
    if (rankRaw !== undefined) {
      let r = rankRaw * focus;
      if (n.type === "app" && focus < 1) r *= APP_INTEGRATION_WEIGHT;
      if (n.metrics.archived) r *= PENALTIES.archived;
      if (n.status === "unmaintained") r *= PENALTIES.unmaintained;
      const days = daysSince(n.metrics.last_commit);
      if (days !== undefined) {
        if (days > 730) r *= PENALTIES.stale730;
        else if (days > 365) r *= PENALTIES.stale365;
      }
      rank = Math.max(0, Math.min(1, r));
    }

    n.scores = {
      ...n.scores,
      popularity: popularity !== undefined ? round(popularity) : undefined,
      freshness: freshness !== undefined ? round(freshness) : undefined,
      rank: rank !== undefined ? round(rank) : undefined,
    };
  }

  assignRings(nodes);
}

function assignRings(nodes: Node[]): void {
  const groups = new Map<string, Node[]>();
  for (const n of nodes) {
    if (n.scores.rank === undefined) continue;
    const parent = n.primary_parent ?? "root";
    (groups.get(parent) ?? groups.set(parent, []).get(parent)!).push(n);
  }
  for (const group of groups.values()) {
    group.sort((a, b) => (b.scores.rank ?? 0) - (a.scores.rank ?? 0));
    const per = Math.max(1, Math.ceil(group.length / RINGS));
    group.forEach((n, i) => {
      n.scores.ring = Math.min(RINGS - 1, Math.floor(i / per));
    });
  }
}

function round(v: number): number {
  return Math.round(v * 1000) / 1000;
}
