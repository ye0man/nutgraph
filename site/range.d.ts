export interface Version {
  major: number;
  minor: number;
  patch: number;
  pre: string[];
  parts: number;
}
export function parseVersion(text: string | undefined | null): Version | null;
export function compareVersions(a: Version, b: Version): number;
export function isBreaking(a: Version, b: Version): boolean;
export function rangeFloor(range: string | undefined, registry?: string): Version | null;
export function acceptsVersion(
  range: string | undefined,
  version: string | undefined,
  registry?: string,
): boolean | null;
