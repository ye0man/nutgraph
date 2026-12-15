import { fetchJson, fetchText } from "../util.js";
import { parseVersion } from "../../site/range.js";

export type RegistryId = "npm" | "crates" | "pypi" | "nuget" | "go" | "pub" | "maven" | "swift" | "git" | "docker";

/** Latest published stable version of a package, from its registry. */
export async function latestVersion(
  registry: RegistryId,
  name: string,
  refresh = false,
): Promise<string | undefined> {
  const opts = { refresh };
  try {
    switch (registry) {
      case "npm": {
        const j = await fetchJson<{ "dist-tags"?: Record<string, string> }>(
          `https://registry.npmjs.org/${encodeNpm(name)}`,
          opts,
        );
        return j?.["dist-tags"]?.latest;
      }
      case "crates": {
        const j = await fetchJson<{
          crate?: { max_stable_version?: string; max_version?: string; newest_version?: string };
        }>(`https://crates.io/api/v1/crates/${name}`, opts);
        return j?.crate?.max_stable_version ?? j?.crate?.max_version ?? j?.crate?.newest_version;
      }
      case "pypi": {
        const j = await fetchJson<{ info?: { version?: string } }>(
          `https://pypi.org/pypi/${name}/json`,
          opts,
        );
        return j?.info?.version;
      }
      case "nuget": {
        const j = await fetchJson<{ versions?: string[] }>(
          `https://api.nuget.org/v3-flatcontainer/${name.toLowerCase()}/index.json`,
          opts,
        );
        return j?.versions?.filter((v) => !parseVersion(v)?.pre.length).pop() ?? j?.versions?.pop();
      }
      case "go": {
        const j = await fetchJson<{ Version?: string }>(
          `https://proxy.golang.org/${name}/@latest`,
          opts,
        );
        return j?.Version;
      }
      case "pub": {
        const j = await fetchJson<{ latest?: { version?: string } }>(
          `https://pub.dev/api/packages/${name}`,
          opts,
        );
        return j?.latest?.version;
      }
      case "maven": {
        const [group, artifact] = name.split(":");
        if (!group || !artifact) return undefined;
        // The repository itself, not search.maven.org: the search index omits artifacts.
        const xml = await fetchText(
          `https://repo1.maven.org/maven2/${group.replace(/\./g, "/")}/${artifact}/maven-metadata.xml`,
          opts,
        );
        const versions = [...(xml ?? "").matchAll(/<version>([^<]+)<\/version>/g)].map((m) => m[1]!);
        return versions.filter((v) => !parseVersion(v)?.pre.length).pop() ?? versions.pop();
      }
      default:
        // swift, git and docker have no registry; callers use the repo's newest tag.
        return undefined;
    }
  } catch {
    return undefined;
  }
}

function encodeNpm(name: string): string {
  return name.startsWith("@") ? name.replace("/", "%2f") : name;
}
