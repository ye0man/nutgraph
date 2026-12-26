import type { SemverLag } from "../schema.js";
import { acceptsVersion, compareVersions, isBreaking, parseVersion, rangeFloor } from "../../site/range.js";

export interface LagResult {
  lag: SemverLag;
  /** would a fresh install of this range pick up the latest release? */
  acceptsLatest?: boolean;
}

/**
 * How far a known pin (otherwise the declared range) trails the latest published stable version.
 *
 * `behind_major` means a breaking release exists that the range does not admit,
 * so someone has to act. An open-ended range (">=0.17") that already admits the
 * latest is at most `behind_minor`. A range ahead of the latest stable (an
 * unreleased major, or a pre-release line) is `ahead`. Anything we cannot parse
 * is `unknown` rather than guessed.
 */
export function computeLag(
  declared: string | undefined,
  latest: string | undefined,
  registry?: string,
  resolved?: string,
): LagResult {
  const pin = parseVersion(resolved);
  const floor = pin ?? rangeFloor(declared, registry);
  const target = parseVersion(latest);
  const accepts = acceptsVersion(declared, latest, registry) ?? undefined;
  if (!floor || !target) return { lag: "unknown", acceptsLatest: accepts };

  const cmp = compareVersions(floor, target);
  let lag: SemverLag = "up_to_date";
  if (cmp > 0 || (cmp === 0 && accepts === false)) lag = "ahead";
  else if (cmp < 0) {
    if (isBreaking(floor, target)) lag = !pin && accepts ? "behind_minor" : "behind_major";
    else if (floor.minor < target.minor) lag = "behind_minor";
    else if (pin || accepts === false) lag = "behind_patch";
  }
  return { lag, acceptsLatest: accepts };
}
