import assert from "node:assert/strict";
import { test } from "node:test";
import { isManifestPath, parseRepoManifests } from "../src/ingest/manifests.js";

const deps = (...files: Array<[string, string]>) =>
  parseRepoManifests(files.map(([path, text]) => ({ path, text }))).dependencies;
const find = (list: ReturnType<typeof deps>, name: string) => list.find((d) => d.name === name);

test("pyproject: extras in an earlier entry do not truncate the list", () => {
  // routstr-core was unconnected because "fastapi[standard]" ended the old regex.
  const d = deps(["pyproject.toml", `[project]\nname = "routstr"\ndependencies = ["fastapi[standard]>=0.115", "cashu>=0.20"]\n`]);
  assert.equal(find(d, "cashu")?.requirements, ">=0.20");
});

test("npm: catalogs, aliases and dev scope", () => {
  const d = deps(
    ["pnpm-workspace.yaml", `catalog:\n  "@cashu/cashu-ts": ^4.2.0\n`],
    ["package.json", JSON.stringify({ dependencies: { "@cashu/cashu-ts": "catalog:", old: "npm:@cashu/crypto@^0.3.0" }, devDependencies: { x: "1" } })],
  );
  assert.equal(find(d, "@cashu/cashu-ts")?.requirements, "^4.2.0");
  assert.equal(find(d, "@cashu/crypto")?.requirements, "^0.3.0");
  assert.equal(find(d, "x")?.scope, "dev");
});

test("cargo: workspace versions, git tags and bare paths", () => {
  const d = deps(
    ["Cargo.toml", `[workspace.dependencies]\ncdk = { version = "0.17.1", default-features = false }\n`],
    ["crates/a/Cargo.toml", `[package]\nname = "a"\n[dependencies]\ncdk = { workspace = true }\ncdk-sqlite = { git = "https://github.com/cashubtc/cdk.git", tag = "v0.16.0" }\nlocal = { path = "../local" }\n[dependencies.serde]\nversion = "1"\n`],
  );
  assert.equal(find(d, "cdk")?.requirements, "0.17.1");
  assert.equal(find(d, "cdk-sqlite")?.requirements, "=0.16.0");
  assert.equal(find(d, "cdk-sqlite")?.repo, "cashubtc/cdk");
  assert.equal(find(d, "serde")?.requirements, "1");
  assert.equal(find(d, "local"), undefined);
});

test("swift: Package.swift and Xcode projects identify packages by repo", () => {
  const swift = deps(["ios/Package.swift", `.package(url: "https://github.com/cashubtc/cdk-swift", exact: "0.18.3")`]);
  assert.deepEqual([swift[0]?.repo, swift[0]?.requirements], ["cashubtc/cdk-swift", "=0.18.3"]);
  const xcode = deps(["a.xcodeproj/project.pbxproj", `X = {\n isa = XCRemoteSwiftPackageReference;\n repositoryURL = "https://github.com/zeugmaster/cashu-swift";\n requirement = {\n kind = upToNextMajorVersion;\n minimumVersion = 0.2.1;\n };\n };`]);
  assert.deepEqual([xcode[0]?.repo, xcode[0]?.requirements], ["zeugmaster/cashu-swift", "^0.2.1"]);
});

test("other ecosystems", () => {
  const nuget = deps(["A.csproj", `<PackageReference Include="DotNut" Version="2.0.1" />`]);
  assert.deepEqual([nuget[0]?.name, nuget[0]?.requirements], ["DotNut", "2.0.1"]);
  const sub = deps([".gitmodules", `[submodule "x"]\n\turl = https://github.com/jooray/cashu-wallet-php.git\n`]);
  assert.equal(sub[0]?.repo, "jooray/cashu-wallet-php");
  const go = deps(["go.mod", `module a\nrequire (\n\tgithub.com/elnosh/gonuts v0.4.2\n\tgithub.com/x/y v1.0.0 // indirect\n)\n`]);
  assert.deepEqual(go.map((d) => d.name), ["github.com/elnosh/gonuts"]);
  const gradle = deps(["gradle/libs.versions.toml", `[versions]\ncdk = "0.18.0"\n[libraries]\ncdk = { module = "org.cashudevkit:cdk-kotlin", version.ref = "cdk" }\n`]);
  assert.deepEqual([gradle[0]?.name, gradle[0]?.requirements], ["org.cashudevkit:cdk-kotlin", "0.18.0"]);
  const pom = deps(["pom.xml", `<project><properties><cashu-lib.version>0.30.5</cashu-lib.version></properties><dependencies><dependency><groupId>g</groupId><artifactId>cashu-lib</artifactId><version>\${cashu-lib.version}</version></dependency></dependencies></project>`]);
  assert.equal(pom[0]?.requirements, "0.30.5");
  const image = deps(["docker-compose.yml", `services:\n  mint:\n    image: cashubtc/nutshell:0.21.0\n`]);
  assert.deepEqual([image[0]?.name, image[0]?.requirements, image[0]?.scope], ["cashubtc/nutshell", "=0.21.0", "service"]);
});

test("example and test code never counts as a shipped dependency", () => {
  const d = deps(["tests/wallet/Cargo.toml", `[dependencies]\ncdk = "0.18"\n`]);
  assert.equal(d[0]?.scope, "dev");
  assert.equal(isManifestPath("ios/Pods/x/package.json"), false);
});

test("an unreadable manifest is reported, not fatal", () => {
  const r = parseRepoManifests([{ path: "Cargo.toml", text: "[[[" }, { path: "package.json", text: `{"dependencies":{"a":"1"}}` }]);
  assert.deepEqual(r.failed, ["Cargo.toml"]);
  assert.equal(r.dependencies.length, 1);
});

test("a podspec wrapping another repo's prebuilt binary is a dependency on that repo", () => {
  const spec = `Pod::Spec.new do |s|\n  s.name = 'CashuDevKit'\n  s.version = '0.18.8'\n  s.source = { :git => 'https://github.com/cashubtc/cdk.git', :tag => s.version.to_s }\n  s.vendored_frameworks = 'Cdk/CashuDevKitFFI.xcframework'\nend\n`;
  const d = deps(["ios/CashuDevKit.podspec", spec]);
  assert.deepEqual([d[0]?.manager, d[0]?.name, d[0]?.requirements, d[0]?.scope, d[0]?.repo], ["git", "cashubtc/cdk", "=0.18.8", "runtime", "cashubtc/cdk"]);
  // A podspec that ships its own sources vendors nothing.
  assert.equal(deps(["Mine.podspec", spec.replace(/\s+s\.vendored_frameworks[^\n]*/, "")]).length, 0);
});

test("a mint image in a test rig is not something the project ships with", () => {
  const compose = `services:\n  mint:\n    image: cashubtc/mintd:0.18.1\n`;
  assert.equal(deps(["tools/regtest-rig/docker-compose.yml", compose]).length, 0);
  assert.equal(deps(["docker-compose.yml", compose]).length, 1);
});

test("a vendored binary follows the source tag, not the wrapper release", () => {
  const requirement = (ref: string) => deps(["Wrapper.podspec", [
    "s.version = '1.0.0'",
    "s.source = { :git => 'https://github.com/cashubtc/cdk.git', " + ref + " }",
    "s.vendored_frameworks = 'CDK.xcframework'",
  ].join("\n")])[0]?.requirements;
  assert.equal(requirement(":tag => 'v0.17.0'"), "=0.17.0");
  assert.equal(requirement(':tag => "v#{s.version}"'), "=1.0.0");
  assert.equal(requirement(":branch => 'main'"), "git:vendored");
  assert.equal(requirement(":tag => upstream.version"), "git:vendored");
});
