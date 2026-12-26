import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import type { DependencyScope } from "../schema.js";
import type { PublishedPackage, RawDependency } from "../hosts/types.js";
import { githubRepoFromGitUrl } from "../util.js";

/**
 * Manifest parsing: a repo's own files are the highest-trust evidence of what
 * it depends on. Every parser returns plain dependencies; anything that needs
 * more than one file (pnpm catalogs, Cargo workspaces, Gradle version catalogs)
 * is resolved in `parseRepoManifests`.
 */

export interface ManifestText {
  path: string;
  text: string;
}

export interface RepoManifests {
  dependencies: RawDependency[];
  /** package names this repo itself publishes or defines */
  publishes: PublishedPackage[];
  /** manifests we recognized but could not parse */
  failed: string[];
}

const EXACT_NAMES = new Set([
  "package.json",
  "pnpm-workspace.yaml",
  "deno.json",
  "deno.jsonc",
  "Cargo.toml",
  "pyproject.toml",
  "go.mod",
  "pubspec.yaml",
  "build.gradle",
  "build.gradle.kts",
  "pom.xml",
  "Package.swift",
  "project.pbxproj",
  "Directory.Packages.props",
  ".gitmodules",
]);
const NAME_PATTERNS = [
  /^requirements[\w.-]*\.txt$/,
  /\.versions\.toml$/,
  /\.csproj$/,
  /^(docker-)?compose[\w.-]*\.ya?ml$/,
  /^Dockerfile[\w.-]*$/,
  /\.podspec$/,
];
const IGNORED_DIRS = /(^|\/)(node_modules|target|\.git|Pods|vendor|third_party|dist|\.yarn)\//;
const NON_PRODUCT_DIRS =
  /(^|\/)(examples?|samples?|demos?|tests?|__tests__|e2e|fixtures|bench(es|marks?)?|integration[-_]?tests?|ci|\.github|\.devcontainer|[\w.-]*(regtest|signet|devnet|localnet|test[-_]?rig)[\w.-]*)\//i;
const SERVICE_FILE = /(^|\/)((docker-)?compose[\w.-]*\.ya?ml|Dockerfile[\w.-]*)$/;

const baseName = (p: string): string => p.split("/").pop() ?? p;

export function isManifestPath(path: string): boolean {
  if (IGNORED_DIRS.test(path)) return false;
  const base = baseName(path);
  return EXACT_NAMES.has(base) || NAME_PATTERNS.some((re) => re.test(base));
}

/** Package manifests before container files, then shallow before deep. */
export function compareManifestPaths(a: string, b: string): number {
  return (
    Number(SERVICE_FILE.test(a)) - Number(SERVICE_FILE.test(b)) ||
    a.split("/").length - b.split("/").length ||
    a.localeCompare(b)
  );
}

type Table = Record<string, unknown>;
const isTable = (x: unknown): x is Table => typeof x === "object" && x !== null && !Array.isArray(x);
const table = (x: unknown): Table => (isTable(x) ? x : {});
const str = (x: unknown): string | undefined => (typeof x === "string" ? x : undefined);

/** Facts from one file that other files in the repo refer to. */
interface RepoContext {
  npmCatalogs: Map<string, string>;
  cargoPublish?: unknown;
  cargoWorkspace: Map<string, unknown>;
}

export function parseRepoManifests(files: ManifestText[]): RepoManifests {
  const out: RepoManifests = { dependencies: [], publishes: [], failed: [] };
  const ctx: RepoContext = { npmCatalogs: new Map(), cargoWorkspace: new Map() };

  for (const f of files) {
    try {
      collectContext(f, ctx);
    } catch {
      /* reported by the main pass below */
    }
  }
  for (const f of files) {
    try {
      const { dependencies, publishes } = parseManifest(f, ctx);
      const nonProduct = NON_PRODUCT_DIRS.test(f.path);
      for (const d of dependencies) {
        // An example or test app's dependency says nothing about what ships.
        if (nonProduct) {
          if (d.scope === "service") continue;
          d.scope = "dev";
        }
        out.dependencies.push(d);
      }
      if (!nonProduct) out.publishes.push(...publishes);
    } catch {
      out.failed.push(f.path);
    }
  }
  return out;
}

function collectContext(f: ManifestText, ctx: RepoContext): void {
  const base = baseName(f.path);
  if (base === "pnpm-workspace.yaml") {
    addCatalogs(table(parseYaml(f.text)), ctx);
  } else if (base === "package.json") {
    const j = table(JSON.parse(f.text));
    addCatalogs(j, ctx);
    addCatalogs(table(j.workspaces), ctx); // bun
  } else if (base === "Cargo.toml") {
    const workspace = table(parseToml(f.text).workspace);
    if (workspace.package) ctx.cargoPublish = table(workspace.package).publish;
    const deps = table(workspace.dependencies);
    for (const [name, spec] of Object.entries(deps)) ctx.cargoWorkspace.set(name, spec);
  }
}

function addCatalogs(source: Table, ctx: RepoContext): void {
  const named: Table = { "": source.catalog, ...table(source.catalogs) };
  for (const [catalog, entries] of Object.entries(named)) {
    for (const [name, range] of Object.entries(table(entries))) {
      const key = catalog === "default" ? "" : catalog;
      if (typeof range === "string") ctx.npmCatalogs.set(`${key}|${name}`, range);
    }
  }
}

interface Parsed {
  dependencies: RawDependency[];
  publishes: PublishedPackage[];
}

type Add = (
  manager: string,
  name: string,
  requirements: string | undefined,
  scope?: DependencyScope,
  repo?: string,
) => void;

function parseManifest(f: ManifestText, ctx: RepoContext): Parsed {
  const out: Parsed = { dependencies: [], publishes: [] };
  const add: Add = (manager, name, requirements, scope = "runtime", repo) => {
    out.dependencies.push({
      manager,
      name: name.trim(),
      requirements: requirements?.trim() || "*",
      manifest: f.path,
      scope,
      ...(repo ? { repo } : {}),
    });
  };
  const publish: Publish = (manager, name, version, internal, cli) => {
    if (typeof name === "string" && name) {
      out.publishes.push({ manager, name, version: str(version), manifest: f.path, internal, ...(cli ? { cli } : {}) });
    }
  };

  const base = baseName(f.path);
  if (base === "package.json") parsePackageJson(f.text, ctx, add, publish);
  else if (/^deno\.jsonc?$/.test(base)) parseDeno(f.text, add);
  else if (base === "Cargo.toml") parseCargo(f.text, ctx, add, publish);
  else if (base === "pyproject.toml") parsePyproject(f.text, add, publish);
  else if (/^requirements.*\.txt$/.test(base)) parseRequirements(f.text, base, add);
  else if (base === "go.mod") parseGoMod(f.text, add);
  else if (base === "pubspec.yaml") parsePubspec(f.text, add, publish);
  else if (base.startsWith("build.gradle")) parseGradle(f.text, add);
  else if (base.endsWith(".versions.toml")) parseVersionCatalog(f.text, add);
  else if (base === "pom.xml") parsePom(f.text, add, publish);
  else if (base === "Package.swift") parsePackageSwift(f.text, add);
  else if (base === "project.pbxproj") parseXcodeProject(f.text, add);
  else if (base.endsWith(".podspec")) parsePodspec(f.text, add);
  else if (base.endsWith(".csproj") || base.endsWith(".props")) parseMsbuild(f.text, base, add, publish);
  else if (base === ".gitmodules") parseGitmodules(f.text, add);
  else if (SERVICE_FILE.test(f.path)) parseContainerImages(f.text, add);
  return out;
}

type Publish = (manager: string, name: unknown, version?: unknown, internal?: boolean, cli?: boolean) => void;

// --- JavaScript -----------------------------------------------------------

const NPM_SECTIONS: Array<[string, DependencyScope]> = [
  ["dependencies", "runtime"],
  ["peerDependencies", "runtime"],
  ["optionalDependencies", "runtime"],
  ["devDependencies", "dev"],
];

function parsePackageJson(text: string, ctx: RepoContext, add: Add, publish: Publish): void {
  const j = table(JSON.parse(text));
  publish("npm", j.name, j.version, j.private === true);
  for (const [section, scope] of NPM_SECTIONS) {
    for (const [name, raw] of Object.entries(table(j[section]))) {
      let range = String(raw);
      let pkg = name;
      if (range.startsWith("catalog:")) {
        range = ctx.npmCatalogs.get(`${range.slice(8).replace(/^default$/, "")}|${name}`) ?? range;
      }
      const alias = range.match(/^npm:((?:@[^/]+\/)?[^@]+)(?:@(.+))?$/);
      if (alias) {
        pkg = alias[1]!;
        range = alias[2] ?? "*";
      }
      add("npm", pkg, range, scope, npmGitRepo(range));
    }
  }
}

/** "github:o/r", "o/r#ref" and git URLs all name a repo directly. */
function npmGitRepo(range: string): string | undefined {
  const short = range.match(/^(?:github:)?([\w.-]+\/[\w.-]+?)(?:\.git)?(?:#.*)?$/);
  if (short && !range.startsWith(".")) return short[1]!.toLowerCase();
  return githubRepoFromGitUrl(range);
}

/** Deno import maps: "npm:@cashu/cashu-ts@^2" or "https://esm.sh/@cashu/cashu-ts@2.1.0". */
function parseDeno(text: string, add: Add): void {
  for (const m of text.matchAll(/(?:npm:\/?|esm\.sh\/)((?:@[\w.-]+\/)?[\w.-]+)(?:@([^"'/\s?]+))?/g)) {
    add("npm", m[1]!, m[2]);
  }
}

// --- Rust -----------------------------------------------------------------

function parseCargo(text: string, ctx: RepoContext, add: Add, publish: Publish): void {
  const t = parseToml(text) as Table;
  const pkg = table(t.package);
  const policy = table(pkg.publish).workspace === true ? ctx.cargoPublish : pkg.publish;
  const internal = policy === false || (Array.isArray(policy) && !policy.includes("crates-io"));
  publish("crates", pkg.name, pkg.version, internal, Array.isArray(t.bin) && t.bin.length > 0);

  const section = (deps: unknown, scope: DependencyScope): void => {
    for (const [key, raw] of Object.entries(table(deps))) {
      let spec = raw;
      if (isTable(raw) && raw.workspace === true) spec = ctx.cargoWorkspace.get(key) ?? raw;
      if (typeof spec === "string") {
        add("crates", key, spec, scope);
        continue;
      }
      const d = table(spec);
      const name = str(d.package) ?? key;
      const git = str(d.git);
      const version = str(d.version);
      if (git) {
        const tag = str(d.tag);
        const ref = str(d.rev)?.slice(0, 10) ?? str(d.branch) ?? tag ?? "HEAD";
        const pinned = tag && /^v?\d/.test(tag) ? `=${tag.replace(/^v/, "")}` : `git:${ref}`;
        add("crates", name, pinned, scope, githubRepoFromGitUrl(git));
      } else if (version) {
        add("crates", name, version, scope);
      }
      // A bare `path` dependency is this repo's own code, not a dependency.
    }
  };
  const all = (x: Table): void => {
    section(x.dependencies, "runtime");
    section(x["build-dependencies"], "runtime");
    section(x["dev-dependencies"], "dev");
  };
  all(t);
  for (const cfg of Object.values(table(t.target))) all(table(cfg));
}

// --- Python ---------------------------------------------------------------

/** PEP 508: "cashu[nostr]>=0.15 ; python_version > '3.9'" or "cashu @ git+https://..." */
function addPep508(line: string, scope: DependencyScope, add: Add): void {
  const m = line.match(/^\s*([A-Za-z0-9][\w.-]*)\s*(?:\[[^\]]*\])?\s*(.*)$/);
  if (!m) return;
  const rest = m[2]!.replace(/\s*;.*$/, "").replace(/^\((.*)\)$/, "$1");
  if (rest.startsWith("@")) {
    const url = rest.slice(1).trim();
    add("pypi", m[1]!, `git:${url.split("@").slice(1).pop() ?? "HEAD"}`, scope, githubRepoFromGitUrl(url));
  } else {
    add("pypi", m[1]!, rest, scope);
  }
}

function parsePyproject(text: string, add: Add, publish: Publish): void {
  const t = parseToml(text) as Table;
  const project = table(t.project);
  const poetry = table(table(t.tool).poetry);
  const cli = [project.scripts, poetry.scripts].some((scripts) => Object.keys(table(scripts)).length > 0);
  publish("pypi", project.name ?? poetry.name, project.version ?? poetry.version, undefined, cli);

  const list = (x: unknown, scope: DependencyScope): void => {
    if (Array.isArray(x)) for (const s of x) if (typeof s === "string") addPep508(s, scope, add);
  };
  list(project.dependencies, "runtime");
  for (const x of Object.values(table(project["optional-dependencies"]))) list(x, "runtime");
  for (const x of Object.values(table(t["dependency-groups"]))) list(x, "dev");

  const poetrySection = (deps: unknown, scope: DependencyScope): void => {
    for (const [name, raw] of Object.entries(table(deps))) {
      if (name.toLowerCase() === "python") continue;
      const d = table(raw);
      const git = str(d.git);
      if (git) {
        add("pypi", name, `git:${str(d.tag) ?? str(d.rev) ?? str(d.branch) ?? "HEAD"}`, scope, githubRepoFromGitUrl(git));
      } else {
        add("pypi", name, str(raw) ?? str(d.version), scope);
      }
    }
  };
  poetrySection(poetry.dependencies, "runtime");
  poetrySection(poetry["dev-dependencies"], "dev");
  for (const g of Object.values(table(poetry.group))) poetrySection(table(g).dependencies, "dev");
}

function parseRequirements(text: string, file: string, add: Add): void {
  const scope: DependencyScope = /dev|test/i.test(file) ? "dev" : "runtime";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, "").trim();
    const egg = line.match(/^(?:-e\s+)?git\+(\S+)$/);
    if (egg) {
      const repo = githubRepoFromGitUrl(egg[1]!);
      const name = egg[1]!.match(/[#&]egg=([\w.-]+)/)?.[1] ?? repo?.split("/")[1];
      if (name) add("pypi", name, "git:HEAD", scope, repo);
    } else if (line && !line.startsWith("-") && !/^https?:/.test(line)) {
      addPep508(line, scope, add);
    }
  }
}

// --- Go -------------------------------------------------------------------

function parseGoMod(text: string, add: Add): void {
  for (const block of text.matchAll(/^require\s*(?:\(([\s\S]*?)^\)|(.+)$)/gm)) {
    for (const raw of (block[1] ?? block[2] ?? "").split(/\r?\n/)) {
      if (/\/\/\s*indirect/.test(raw)) continue;
      const m = raw.trim().match(/^(\S+)\s+(v\S+)/);
      if (m) add("go", m[1]!, m[2]!, "runtime", m[1]!.startsWith("github.com/") ? githubRepoFromGitUrl(m[1]!) : undefined);
    }
  }
}

// --- Dart -----------------------------------------------------------------

function parsePubspec(text: string, add: Add, publish: Publish): void {
  const t = table(parseYaml(text));
  publish("pub", t.name, t.version, t.publish_to === "none");
  for (const [section, scope] of [["dependencies", "runtime"], ["dev_dependencies", "dev"]] as const) {
    for (const [name, raw] of Object.entries(table(t[section]))) {
      const d = table(raw);
      const git = str(d.git) ?? str(table(d.git).url);
      if (git) add("pub", name, `git:${str(table(d.git).ref) ?? "HEAD"}`, scope, githubRepoFromGitUrl(git));
      else if (d.path !== undefined) add("pub", name, `path:${String(d.path)}`, scope);
      else if (!isTable(raw)) add("pub", name, raw == null ? "*" : String(raw), scope);
      else if (typeof d.version === "string") add("pub", name, d.version, scope);
    }
  }
}

// --- JVM ------------------------------------------------------------------

/** Gradle: `group:artifact[:version]` coordinates, with same-file variables resolved. */
function parseGradle(text: string, add: Add): void {
  const lookup = (v: string | undefined): string | undefined => {
    const name = v?.match(/^\$\{?([\w.]+)\}?$/)?.[1]?.split(".").pop();
    if (!name) return v;
    return text.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`))?.[1];
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\s*\/\/.*$/, "");
    const m = line.match(/(\w+)[\s(]*["']([\w.-]+):([\w.-]+)(?::([^"'\s)@]+))?(?:@\w+)?["']/);
    if (m) add("maven", `${m[2]}:${m[3]}`, lookup(m[4]), /test/i.test(m[1]!) ? "dev" : "runtime");
  }
}

/** Gradle version catalog (gradle/libs.versions.toml). */
function parseVersionCatalog(text: string, add: Add): void {
  const t = parseToml(text) as Table;
  const versions = table(t.versions);
  const resolve = (x: unknown): string | undefined => {
    const ref = str(table(x).ref);
    const value = ref ? versions[ref] : x;
    return str(value) ?? str(table(value).strictly) ?? str(table(value).require);
  };
  for (const raw of Object.values(table(t.libraries))) {
    if (typeof raw === "string") {
      const [g, a, v] = raw.split(":");
      if (g && a) add("maven", `${g}:${a}`, v);
      continue;
    }
    const d = table(raw);
    const name = str(d.module) ?? (d.group && d.name ? `${String(d.group)}:${String(d.name)}` : undefined);
    if (name) add("maven", name, resolve(d.version));
  }
}

function parsePom(text: string, add: Add, publish: Publish): void {
  const tag = (xml: string, name: string): string | undefined =>
    xml.match(new RegExp(`<${name}>\\s*([^<]+?)\\s*</${name}>`))?.[1];
  const props = text.match(/<properties>([\s\S]*?)<\/properties>/)?.[1] ?? "";
  const parent = text.match(/<parent>([\s\S]*?)<\/parent>/)?.[1] ?? "";
  // What is left after removing nested blocks is the project's own identity.
  const own = text.replace(
    /<(parent|dependencies|dependencyManagement|build|profiles|properties|reporting|distributionManagement|repositories)>[\s\S]*?<\/\1>/g,
    "",
  );
  const group = tag(own, "groupId") ?? tag(parent, "groupId");
  const version = tag(own, "version") ?? tag(parent, "version");
  const expand = (v: string | undefined): string | undefined =>
    v?.replace(/\$\{([^}]+)\}/g, (all, key: string) => {
      if (/^(project\.)?version$/.test(key)) return version ?? all;
      if (/^(project\.)?groupId$/.test(key)) return group ?? all;
      return tag(props, key.replace(/\./g, "\\.")) ?? all;
    });
  const artifact = tag(own, "artifactId");
  if (group && artifact) publish("maven", `${group}:${artifact}`, version);

  for (const block of text.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)) {
    const g = expand(tag(block[1]!, "groupId"));
    const a = tag(block[1]!, "artifactId");
    if (!g || !a) continue;
    add("maven", `${g}:${a}`, expand(tag(block[1]!, "version")), tag(block[1]!, "scope") === "test" ? "dev" : "runtime");
  }
}

// --- Swift ----------------------------------------------------------------
// Swift has no registry: a package is identified by its repository URL.

function parsePackageSwift(text: string, add: Add): void {
  const code = text.replace(/^\s*\/\/.*$/gm, "");
  for (const m of code.matchAll(/\.package\(\s*(?:name:\s*"[^"]*"\s*,\s*)?url:\s*"([^"]+)"\s*,([^\n]*(?:\n[^\n]*)?)/g)) {
    const repo = githubRepoFromGitUrl(m[1]!);
    if (!repo) continue;
    const spec = m[2]!;
    const value = spec.match(/"([^"]+)"/)?.[1];
    const label = spec.match(/\b(exact|branch|revision|upToNextMinor|upToNextMajor|from)\b/)?.[1];
    add("swift", repo, swiftRange(label, value, spec), "runtime", repo);
  }
}

function swiftRange(kind: string | undefined, value: string | undefined, spec = ""): string {
  if (!value) return "*";
  if (kind === "branch" || kind === "revision") return `git:${value}`;
  if (kind === "exact" || kind === "exactVersion") return `=${value}`;
  if (kind?.startsWith("upToNextMinor")) return `~${value}`;
  const until = spec.match(/"[^"]+"\s*\.\.<\s*"([^"]+)"/)?.[1];
  return until ? `>=${value} <${until}` : `^${value}`;
}

/**
 * A podspec that wraps a prebuilt binary of another repo: an app carrying a
 * library as an xcframework, with no package coordinate anywhere. The spec's
 * `source` names the repo the binary was built from, and its version the release.
 * A project's own podspec names its own repo, which the resolver drops as a self-reference.
 */
function parsePodspec(text: string, add: Add): void {
  const code = text.replace(/^\s*#.*$/gm, "");
  if (!/\.vendored_(frameworks?|librar(y|ies))\s*=/.test(code)) return;
  const source = code.match(/(\w+)\.source\s*=\s*\{((?:#\{[^}]*\}|[^}])*)\}/);
  const hash = source?.[2] ?? "";
  const repo = githubRepoFromGitUrl(hash.match(/:git\s*=>\s*["']([^"']+)["']/)?.[1] ?? "");
  if (!repo) return;
  // The pod is a wrapper. Its own release only identifies the binary when the tag references it.
  const tag = hash.match(/:tag\s*=>\s*([^,]+)/)?.[1]?.trim();
  const literal = tag?.match(/^["']v?(\d[\w.+-]*)["']$/)?.[1];
  const ref = tag?.replace(/^"v?#\{(.+)\}"$/, "$1").replace(/\.to_s$/, "");
  const wrapper = code.match(/(\w+)\.version\s*=\s*["']v?(\d[\w.+-]*)["']/);
  const version = literal ?? (ref === source?.[1] + ".version" && wrapper?.[1] === source?.[1] ? wrapper?.[2] : undefined);
  add("git", repo, version ? `=${version}` : "git:vendored", "runtime", repo);
}

function parseXcodeProject(text: string, add: Add): void {
  for (const m of text.matchAll(/isa = XCRemoteSwiftPackageReference;([\s\S]*?\};)/g)) {
    const repo = githubRepoFromGitUrl(m[1]!.match(/repositoryURL = "?([^";]+)"?;/)?.[1] ?? "");
    if (!repo) continue;
    const kind = m[1]!.match(/kind = (\w+);/)?.[1];
    const value = m[1]!.match(/(?:minimumVersion|version|branch|revision) = "?([^";]+)"?;/)?.[1];
    add("swift", repo, swiftRange(kind, value), "runtime", repo);
  }
}

// --- .NET -----------------------------------------------------------------

function parseMsbuild(text: string, base: string, add: Add, publish: Publish): void {
  if (base.endsWith(".csproj")) {
    const id = text.match(/<PackageId>([^<]+)<\/PackageId>/)?.[1] ?? base.replace(/\.csproj$/, "");
    publish("nuget", id, text.match(/<Version>([^<]+)<\/Version>/)?.[1]);
  }
  const scope: DependencyScope = /tests?\.csproj$/i.test(base) ? "dev" : "runtime";
  for (const m of text.matchAll(/<Package(?:Reference|Version)\s([^>]*)>/g)) {
    const name = m[1]!.match(/Include="([^"]+)"/)?.[1];
    if (name) add("nuget", name, m[1]!.match(/Version="([^"]+)"/)?.[1], scope);
  }
}

// --- Source and container references ----------------------------------------

function parseGitmodules(text: string, add: Add): void {
  for (const m of text.matchAll(/^\s*url\s*=\s*(\S+)/gm)) {
    const repo = githubRepoFromGitUrl(m[1]!);
    if (repo) add("git", repo, "git:submodule", "runtime", repo);
  }
}

/** Images a project runs alongside itself, e.g. `image: cashubtc/nutshell:0.21.0`. */
function parseContainerImages(text: string, add: Add): void {
  for (const m of text.matchAll(/^\s*(?:image:|FROM)\s+["']?([\w./-]+?)(?::([\w.-]+))?(?:@sha256:\w+)?["']?(?:\s|$)/gm)) {
    const tag = m[2];
    add("docker", m[1]!.replace(/^docker\.io\//, ""), tag && parseableTag(tag) ? `=${tag.replace(/^v/, "")}` : `git:${tag ?? "latest"}`, "service");
  }
}

const parseableTag = (tag: string): boolean => /^v?\d+(\.\d+)+/.test(tag);
