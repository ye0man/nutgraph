import type { CodeHost, HostRead, RepoContents, RepoMeta } from "./types.js";
import {
  compareManifestPaths,
  isManifestPath,
  parseRepoManifests,
  type ManifestText,
} from "../ingest/manifests.js";
import { fetchResult, pMap } from "../util.js";
import { MAX_MANIFESTS, MAX_SOURCE_FILES, isFirstPartySource, newestStable, platformsFromPaths } from "./github.js";

/**
 * A Forgejo (or Gitea) instance, read through its public API: git.cashu.dev.
 *
 * Only `/api/v1` is used. The instance's web pages, including its raw-file
 * URLs, sit behind a browser check that a script is not meant to pass; the API
 * is the door left open for programs.
 */

interface Blob {
  path: string;
  type: string;
  sha: string;
  size?: number;
}

interface ApiRepo {
  full_name?: string;
  stars_count?: number;
  forks_count?: number;
  open_issues_count?: number;
  release_counter?: number;
  created_at?: string;
  updated_at?: string;
  archived?: boolean;
  empty?: boolean;
  language?: string;
  website?: string;
  default_branch?: string;
  fork?: boolean;
  parent?: { full_name?: string } | null;
}

export class ForgejoHost implements CodeHost {
  readonly id = "forgejo";
  private api: string;
  private refresh: boolean;
  private blobs = new Map<string, Blob[]>();
  private branches = new Map<string, string>();

  constructor(opts: { api?: string; refresh?: boolean } = {}) {
    this.api = (opts.api ?? "https://git.cashu.dev/api/v1").replace(/\/+$/, "");
    this.refresh = opts.refresh ?? false;
  }

  fileUrl(repo: string, path: string): string {
    const branch = this.branches.get(repo);
    const ref = branch ? "branch/" + encodeURIComponent(branch) : "commit/HEAD";
    return this.api.replace(/\/api\/v1$/, "") + "/" + repo + "/src/" + ref + "/" +
      path.split("/").map(encodeURIComponent).join("/");
  }

  private repoUrl(repo: string, rest = ""): string {
    return `${this.api}/repos/${repo.split("/").map(encodeURIComponent).join("/")}${rest}`;
  }

  private async get<T>(url: string): Promise<HostRead<T>> {
    const res = await fetchResult(url, { refresh: this.refresh, silent: true, headers: { accept: "application/json" } });
    if (res.status !== "ok") return { status: res.status };
    try {
      return { status: "ok", value: JSON.parse(res.text ?? "null") as T };
    } catch {
      // An HTML page where JSON was expected: the instance did not let us in.
      return { status: "failed" };
    }
  }

  async fetchRepoMeta(repo: string): Promise<HostRead<RepoMeta>> {
    const read = await this.get<ApiRepo>(this.repoUrl(repo));
    if (read.status !== "ok") return read;
    const r = read.value;
    if (!r?.full_name || r.empty) return { status: "missing" };
    if (r.default_branch) this.branches.set(repo, r.default_branch);

    const [tags, releases, commits] = await Promise.all([
      this.get<Array<{ name?: string }>>(this.repoUrl(repo, "/tags?limit=30")),
      this.get<Array<{ published_at?: string }>>(this.repoUrl(repo, "/releases?limit=1")),
      this.get<Array<{ commit?: { committer?: { date?: string } } }>>(
        this.repoUrl(repo, "/commits?limit=1&stat=false&verification=false&files=false"),
      ),
    ]);
    const list = <T>(x: HostRead<T[]>): T[] => (x.status === "ok" && Array.isArray(x.value) ? x.value : []);
    const full = r.full_name.toLowerCase();
    return {
      status: "ok",
      value: {
        stars: r.stars_count,
        forks: r.forks_count,
        openIssues: r.open_issues_count,
        releases: r.release_counter,
        createdAt: r.created_at,
        pushedAt: r.updated_at,
        lastCommit: list(commits)[0]?.commit?.committer?.date,
        lastRelease: list(releases)[0]?.published_at,
        archived: r.archived,
        language: r.language?.toLowerCase() || undefined,
        forkOf: r.fork ? r.parent?.full_name?.toLowerCase() : undefined,
        latestVersion: newestStable(list(tags).map((t) => t.name ?? "")),
        movedTo: full === repo.toLowerCase() ? undefined : full,
        homepage: r.website?.trim() || undefined,
      },
    };
  }

  /** Walk the repo tree and parse every manifest, nested ones included. */
  async fetchContents(repo: string): Promise<HostRead<RepoContents>> {
    let branch = this.branches.get(repo);
    if (!branch) {
      const meta = await this.get<ApiRepo>(this.repoUrl(repo));
      if (meta.status !== "ok") return { status: meta.status };
      if (!meta.value?.default_branch || meta.value.empty) return { status: "missing" };
      branch = meta.value.default_branch;
      this.branches.set(repo, branch);
    }
    const tree: Blob[] = [];
    // The tree comes in pages; a repo with more files than this is read partially, which is still useful.
    for (let page = 1; page <= 10; page++) {
      const read = await this.get<{ tree?: Blob[]; truncated?: boolean; total_count?: number }>(
        this.repoUrl(repo, `/git/trees/${encodeURIComponent(branch)}?recursive=true&per_page=1000&page=${page}`),
      );
      if (read.status !== "ok") {
        if (page === 1) return { status: read.status };
        break;
      }
      const entries = read.value?.tree ?? [];
      tree.push(...entries);
      if (!entries.length || tree.length >= (read.value?.total_count ?? 0)) break;
    }
    this.blobs.set(repo, tree.filter((t) => t.type === "blob"));

    const manifests = this.blobs
      .get(repo)!
      .filter((t) => isManifestPath(t.path))
      .sort((a, b) => compareManifestPaths(a.path, b.path))
      .slice(0, MAX_MANIFESTS);
    const files: ManifestText[] = [];
    const unread: string[] = [];
    await pMap(manifests, 4, async (blob) => {
      const text = await this.readBlob(repo, blob);
      if (text === undefined) unread.push(blob.path);
      else files.push({ path: blob.path, text });
    });
    files.sort((a, b) => compareManifestPaths(a.path, b.path));
    const parsed = parseRepoManifests(files);
    return {
      status: "ok",
      value: {
        dependencies: parsed.dependencies,
        publishes: parsed.publishes,
        manifests: files.length,
        failed: [...parsed.failed, ...unread],
      },
    };
  }

  /** One file through the API, cached by blob sha so it is fetched again only when it changes. */
  private async readBlob(repo: string, { path, sha }: Blob): Promise<string | undefined> {
    const branch = this.branches.get(repo);
    if (!branch) return undefined;
    const url = this.repoUrl(
      repo,
      `/raw/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(branch)}`,
    );
    const res = await fetchResult(url, { cacheKey: `forgejo-blob:${sha}:${path}`, maxAgeMs: Infinity, silent: true });
    if (res.status === "ok") return res.text ?? "";
    return res.status === "missing" ? "" : undefined;
  }

  listFiles(repo: string): string[] {
    return (this.blobs.get(repo) ?? []).map((b) => b.path);
  }

  hasFile(repo: string, path: string): boolean | undefined {
    return this.blobs.get(repo)?.some((b) => b.path === path);
  }

  platformHints(repo: string): string[] {
    return platformsFromPaths(this.listFiles(repo));
  }

  async readFile(repo: string, path: string): Promise<string | undefined> {
    const blob = this.blobs.get(repo)?.find((b) => b.path === path);
    if (!blob || (blob.size ?? 0) > 12_000_000) return undefined;
    return (await this.readBlob(repo, blob)) || undefined;
  }

  async findSource(repo: string, path: RegExp, text: RegExp): Promise<string | undefined> {
    const candidates = (this.blobs.get(repo) ?? [])
      .filter((b) => isFirstPartySource(b.path) && path.test(b.path) && (b.size ?? 0) < 500_000)
      .sort((a, b) => a.path.length - b.path.length)
      .slice(0, MAX_SOURCE_FILES);
    for (const blob of candidates) {
      if (text.test((await this.readBlob(repo, blob)) ?? "")) return blob.path;
    }
    return undefined;
  }
}
