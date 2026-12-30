# nutgraph

A knowledge graph of the Cashu ecosystem: the protocol spec at the center,
core modules and language bindings around it, and the wallets, mints, apps and
tools that depend on them in orbit.

The **dataset is the product**. The interactive visualization is one client of
it; release tooling and agent context are the others.

> **Live site: https://ye0man.github.io/nutgraph/**
>
> Six views: the [map](https://ye0man.github.io/nutgraph/),
> a [sortable list](https://ye0man.github.io/nutgraph/list.html),
> [who supports which NUT](https://ye0man.github.io/nutgraph/matrix.html),
> [release impact](https://ye0man.github.io/nutgraph/impact.html),
> [can I drop it?](https://ye0man.github.io/nutgraph/compat.html) and
> [what changed](https://ye0man.github.io/nutgraph/changes.html). The data is
> published next to them, see [Using the data](#using-the-data).

## What it does

1. **Discovery** -- surface projects that are popular, fresh, and maintained,
   and show a newcomer what to actually go try.
2. **Release management** -- given a core library release, see every project
   that depends on it, which version they pin, and who may break.
3. **Context** -- a regenerated machine-readable bundle an agent can query.

## Using the data

Everything is served from `https://ye0man.github.io/nutgraph/`:

| file | contents |
| --- | --- |
| [`llms.txt`](https://ye0man.github.io/nutgraph/llms.txt) | short orientation for agents |
| [`data/manifest.json`](https://ye0man.github.io/nutgraph/data/manifest.json) | build time, freshness, counts, file list |
| [`data/schema.md`](https://ye0man.github.io/nutgraph/data/schema.md) | node and edge types, field meanings |
| [`data/impact.json`](https://ye0man.github.io/nutgraph/data/impact.json) | per library: who depends on it, on which version |
| [`data/compat.json`](https://ye0man.github.io/nutgraph/data/compat.json) | per protocol change: the share of live mints running a release that has it |
| [`data/changes.json`](https://ye0man.github.io/nutgraph/data/changes.json), [`feed.xml`](https://ye0man.github.io/nutgraph/feed.xml) | what changed between nightly builds, as data and as an Atom feed |
| [`data/nodes.jsonl`](https://ye0man.github.io/nutgraph/data/nodes.jsonl), [`data/edges.jsonl`](https://ye0man.github.io/nutgraph/data/edges.jsonl) | the graph, one record per line |
| [`graph.json`](https://ye0man.github.io/nutgraph/graph.json) | the graph in one file |

`generated_at` is when the files were written; `freshness` is how current the
evidence behind them is. Check the second one.

## A badge for your project

Every project with a dependency on something in the graph has a status page and
a badge that says where it stands against the library it is built on:
"cashu-ts: current", "cashu-ts: 2 majors behind". Both are regenerated nightly. A "current" badge requires a matching lockfile pin. "Current line" describes the declared range when the installed version is unknown.

```markdown
[![cashu-ts status](https://ye0man.github.io/nutgraph/badge/OWNER/REPO.svg)](https://ye0man.github.io/nutgraph/project.html?id=OWNER/REPO)
```

Use your repo's owner and name in lowercase. The status page
(`project.html?id=OWNER/REPO`) shows the same thing in full, with a copy button
for this snippet, and a badge per dependency at `badge/OWNER/REPO/LIBRARY_OWNER/LIBRARY_REPO.svg`.

## Architecture

```
1. INGEST     repos + services  -> raw metadata, manifests, registry data
2. RESOLVE    raw              -> canonical projects (nodes) + edges w/ provenance
3. SCORE      graph            -> metrics, rankings, staleness
4. CHECK      graph            -> refuse to publish stale or gutted data
5. BUILD      graph            -> graph.json, agent files, impact report, snapshot
```

Implemented: **ingest** of the awesome-cashu README, the NUTs spec, repo
metadata and manifests (including nested monorepo manifests), the mint
directory JSON, live mints (NIP-87 relays, directories, `/v1/info` over
clearnet/Tor), and per-repo `nut-support.yaml`; **resolve** of node identity
(including URL redirects and same-codebase facets), role-scoped NUT support,
version-aware dependencies, tiers, ranking and mint/software edges; **build** of
`site/` (the published artifact), dated snapshots, and `DATA_QUALITY.md`.

### Freshness and the publish check

Responses are cached under `data/cache/` for 12 hours
(`NUTGRAPH_MAX_AGE_HOURS`), so every nightly run re-reads its sources. File
contents are cached by git blob sha and never expire. If a refetch fails, the
expired copy is used and reported as `STALE_SOURCE`. Download counts are refetched
weekly.

Before anything is written, [`src/check.ts`](./src/check.ts) compares the new
graph with the live one. The build fails, and the last good version stays
published, if the schema is invalid, edges dangle, the awesome-cashu list could
not be read, no tracked project has a commit in the last 5 days, under 90% of
repos were readable, a required source has been stale for over 3 days
(download counts and third-party mint directories are optional), more than 20% of the
nodes of one type disappeared, or any edge type shrank by more than 20%. A
project that is still in the graph under a different type has been reclassified,
not lost, and does not count. Rejected output goes to `dist/`. If a large drop is
real, rebuild with `npm run build -- --force`.

### What changed

Every build writes a dated snapshot to `snapshots/`. A snapshot is not the whole
graph: it keeps only what later comparisons read (each node's id, type, name,
status, linkage and, for mints, probe success, software and version; each dependency's range
and newest release; what each mint runs), as one row per line. That is about 65
KB a night, around 24 MB a year. The full graph for any past date is in the git
history of `site/graph.json`:

```sh
git log --format='%h %ad' --date=short -- site/graph.json   # find the commit for a date
git show <commit>:site/graph.json > graph-then.json
```

[`src/build/changelog.ts`](./src/build/changelog.ts)
compares each one with the build before it and writes `data/changes.json` and
`feed.xml`: new and delisted projects, library releases, projects that moved to
a different version, dependencies gained or dropped, status changes, new NUTs,
and mints seen for the first time. Three rules keep it readable:

- A mint is reported the first time it answers, not each time it comes back online.
- A project that reappears under a new id the same night (its repo moved) is not reported.
- More than 25 events of one kind in a day are folded into one line, and a day on
  which the schema version changed carries a note. Both usually mean nutgraph
  changed, not the ecosystem.

`npm run changes` rebuilds both files from the snapshots on disk without reading
any source.

### Can I drop it?

Wallets carry compatibility code for every protocol change until someone can
say that mints have moved on. [`ontology/changes.yaml`](./ontology/changes.yaml)
lists protocol changes and the first release of each mint implementation that
has them; [`src/build/compat.ts`](./src/build/compat.ts) counts, every night, how
many live mints report a release at or past it.

- Only mints that answered the probe count, once each. Directory-only listings and versions do not establish coverage.
- A mint is judged from the version it reports in `/v1/info`. It is never asked
  for a quote to see which fields come back.
- A fork that renames itself, a mint that reports no version, and an
  implementation with no recorded release are "can't tell". They are left out of
  the percentage, not counted for or against.
- A change is marked safe to drop once a maintainer confirms the release versions
  and 95% of judged mints have had it for 30 consecutive days. A missing build
  breaks the streak. The report exposes coverage alone as `threshold_met`.

Old code waits on one of three things, and an entry says which (`waits_on`):

- **`mints`** (the default): a wallet keeps an old path until mints upgrade.
  Counted as above.
- **`wallets`**: a mint keeps an old path until wallets upgrade. Counted over
  active wallets, apps and tools that ship with a tracked wallet library
  (`libraries` in the catalogue). A project is judged by the version its
  lockfile pins. Without a lockfile it has the change only if the lowest
  release its range allows does, lacks it only if the range cannot reach the
  release, and is "can't tell" in between. Every project counts once.
- **`data`**: the old path serves tokens already issued or keysets still in
  service. No software version says when those are gone, so the entry is listed
  with the reason (`not_measurable`) and never scored.

To add a change, find the pull request that implemented it in each
implementation (mint implementations for `mints`, wallet libraries for
`wallets`) and the first release tag containing that merge, and add an entry
with both links. Leave `confirmed: false` until a maintainer of the
implementations has checked it.

## The curation line

Humans curate the **ontology**; machines compute the **edges**.

- **Automated (no human):** dependencies, declared and locked versions,
  stars/contributors/commits/releases, registry downloads, creation dates, mint
  `/v1/info` probes.
- **Curated (`ontology/`):** canonical project identity (repos, aliases, URL
  redirects, dedupe), node **type**, which things are core modules, which are
  bindings of which core, which same-codebase roles are facets (mint, CLI
  wallet), and each node's **tier**.
- **Declared (`nut-support.yaml`):** the repo owner's explicit NUT support by
  role (`wallet`, `mint`, `library`). Direct implementers only; never inherited.
- **Escape hatch (`overrides/edges.yaml`):** edges machine collection cannot see.

Litmus test: *if a field changes when the world changes, compute it; if it only
changes when our understanding changes, curate it.*

Found something wrong? [CONTRIBUTING.md](./CONTRIBUTING.md) says where each kind
of fact lives and how to check a change.

## Where to try a project

Each project carries a `homepage` (the website awesome-cashu links, else the one
set on its repo; never a code host) and `platforms` (`ios`, `android`, `web`,
`desktop`, `cli`, `extension`). Platforms come from the awesome-cashu line first
(store links, and plain words such as "for Android"), then from build files in
the repo (an Xcode project, `android/app/`, a Tauri config). Anything read from
build files is marked `inferred` in the node's `sources`. Set `homepage` or
`platforms` in `ontology/projects.yaml` to correct either.

## The hierarchy model

`primary_parent` is the nesting edge (from dependencies, or curated in the
ontology). Every node also gets a `tier`, which drives the radius; `scores.ring`
only spreads nodes *inside* a tier.

| tier | layer | examples |
| --- | --- | --- |
| 0 | spec | `spec` |
| 1 | NUTs | mandatory and optional NUT rings |
| 2 | core libs | cashu-ts, cdk, nutshell |
| 3 | core-adjacent | language bindings, first-party facets (Nutshell mint/CLI) |
| 4 | SDKs and independent implementations | coco, CashuSwift, DotNut |
| 5 | applications | wallets, apps, mint software, mints, tools, other libraries |

Within a tier, `scores.rank` orders projects by popularity and activity, scaled
by `scores.focus`. A Cashu-first project scores 1, a mention in the description
or an app's topics scores 0.85, and projects without these signals score 0.7.
Focus is available even when the project lacks metrics for a rank.

An app gets full focus when its name or repo names Cashu or ecash, when a
NUT or mint name is backed by a Cashu topic or description, or when a Cashu
topic accompanies a payment-specific category such as HTTP 402 or redeem tools.
For other apps, the ranking halves the contribution of project-wide metrics
after applying focus, since those metrics also reflect unrelated features.

A project's `type` comes from its awesome-cashu section, with two corrections:
the "Wallets - Nostr NIP-60/61 support" section lists Nostr clients and
marketplaces, which are typed `app`, and "Nostr Libraries" are typed `library`.
Subsections that describe a project become `tags` (`marketplace`, `messenger`,
`ai-payments`, `http-402`, `nostr`, `lightning-wallet`, ...).

A **facet** (`facet_of`) is a role that shares its parent's codebase, not a
separate implementation. It nests under the canonical project, inherits its repo
for metrics/dependencies, and does not carry its own NUT claims.

A project nests under the most specific thing it ships with: an app using coco and
cashu-ts sits under coco. Dependencies that appear only in tests, examples or
container files never decide where a library goes.

### Why a project is unconnected

Every project carries a `linkage` saying what its place is based on:

| linkage | meaning |
| --- | --- |
| `dependency` | depends on another project in the graph |
| `fork` | a fork, or a copied codebase that still defines the original's package |
| `own_implementation` | has its own NUT-00 hash-to-curve code, so it attaches to the spec |
| `no_cashu_dependency` | manifests were read and none names a Cashu package we know |
| `no_manifest` | public repo with nothing to read dependencies from |
| `no_repo` | listed by website only |
| `repo_unavailable` | the repo is deleted, private or empty |
| `not_checked` | a code host with no adapter or one switched off in `ontology/hosts.yaml`, or the read failed |

The last five have no place in the hierarchy, so the map lists them separately.

The slider under the map winds it back: at each month, only the projects whose
repos existed by then are drawn, and Play runs from September 2022 to today. It
shows today's active projects by when each began, not the projects that were
active at the time, and it leaves mints out of the past because nutgraph does
not know when each one started. A month can be linked: `?until=2024-01`.

Clicking a hub on the map (or a tab above it) steps into that branch: the hub moves
to the centre with everything that depends on it and the version each declares.
Branches have their own links, e.g. `?view=cashubtc/cdk`.
`PACKAGE_UNMAPPED` in the ledger lists Cashu-looking packages nobody in the graph
owns; each is an edge we are probably missing.

## NUT support declarations

Repos can ship a machine-readable `nut-support.yaml`:

```yaml
repo: cashubtc/cdk
roles:
  wallet:  { nuts: ["00", "07", "11"] }
  mint:    { nuts: ["00", "04", "05"] }
  library: { nuts: ["00", "01", "02"] }
```

nutgraph reads it from the root of every GitHub repo in the graph, whoever owns
it. A missing file is fine; an unknown role or NUT id is reported in
`DATA_QUALITY.md`. The schema lives in
[`schema/nut-support.schema.json`](./schema/nut-support.schema.json).

### Declare your project's NUT support

Until a project says which NUTs it implements, nutgraph only knows what the
[`cashubtc/nuts` README](https://github.com/cashubtc/nuts) credits it with, which
is incomplete. To state it yourself:

1. Add `nut-support.yaml` to the root of your repo's default branch.
2. List NUTs under the roles your code plays: `wallet`, `mint`, `library`. Use
   only NUTs your own code implements, not ones a dependency implements for you.
3. Wait for the next nightly build. Your claims appear on your project's panel
   with `repo-declared` as their source, and `NUT_SUPPORT_DECLARED` in
   [`DATA_QUALITY.md`](./DATA_QUALITY.md) lists your repo.

```yaml
# nut-support.yaml
repo: your-org/your-wallet
roles:
  wallet: { nuts: ["00", "01", "02", "03", "04", "05", "07", "08", "12"] }
```

## Run it

```sh
npm install
npm run build                 # full pipeline; writes site/, DATA_QUALITY.md and a snapshot
npm run graph                 # summary only, may update fetch caches
npm run impact -- cashubtc/cashu-ts   # who depends on a lib, most-at-risk first
npm run changes               # rebuild the changelog, coverage and feed from snapshots/
npm run typecheck
npm test
```

Set `GITHUB_TOKEN` (or have `gh` authenticated) for metadata. Mint discovery is
controlled by `NUTGRAPH_MINT_SOURCES` (default `seed,directory_json,nostr`;
`directory_json` reads the mint directory and any directory in
`discovery/sources.yaml` with a `json_url`, such as MintRadar; add
`directories` to also scrape the pages of those without one)
and `NUTGRAPH_TOR_SOCKS` (e.g. `socks5h://127.0.0.1:9050`) to reach `.onion`
mints. Other test filters: `NUTGRAPH_REPOS=owner/a,owner/b`,
`NUTGRAPH_LIMIT=N`, `NUTGRAPH_MINT_LIMIT=N`. Pass `--refresh` to ignore cached
responses.

### The link preview image

`site/og.png` is what a link to the site shows in a chat or on a social network.
It is a photograph of the map's card view, `site/?card`: the map with no
controls, always dark, with the name and the counts beside it. The nightly job
retakes it with the runner's Chrome; the committed copy is the fallback. To
retake it by hand, serve `site/` and run any Chromium-based browser headless:

```sh
chrome --headless=new --hide-scrollbars --window-size=1200,630 \
  --virtual-time-budget=12000 --screenshot=site/og.png "http://localhost:3000/?card"
```

### View the site

```sh
npm run build
npx serve site      # or: python -m http.server -d site
```

`npm run build` writes `site/graph.json`; the viewer is a self-contained static
page (d3 from CDN) that can be deployed to GitHub Pages. A nightly workflow
(`.github/workflows/nutgraph.yml`) rebuilds the graph, commits refreshed
outputs, and deploys the site.

jakedat.com shows the same views on its own pages. It copies the scripts and
`site/views.css` from here with its own sync script, and brings its own version
of `site/host.js`, which holds everything that differs between the two sites.
So a data address or a link to another view belongs in `host.js`, and page
layout in `style.css` rather than `views.css`.

## Repo layout

```
ontology/     curated: changes.yaml (protocol changes and the releases that have them), core.yaml, bindings.yaml, facets.yaml, projects.yaml, packages.yaml, sections.yaml, hosts.yaml
discovery/    curated: sources.yaml (mint discovery), mints-seed.yaml
overrides/    curated: edges.yaml (dependencies no manifest can show)
schema/       JSON schema for repo-side nut-support.yaml
src/hosts/    CodeHost adapters: github, forgejo (git.cashu.dev)
src/ingest/   readme, nuts, nut-support, manifests, registries, mints/ (nostr, directories, probe)
src/resolve/  identity, packages, dependencies (edges, forks, linkage), versions
src/score/    profiles, rank (popularity/freshness/rings)
src/build/    graph compose, release impact, changelog, protocol change coverage
src/check.ts  publish check
site/         published as is: map, release impact, changes, dataset (data/ and feed.xml are generated)
test/         unit tests (npm test)
.github/      nightly build + GitHub Pages deploy
dist/         builds the publish check rejected (gitignored)
snapshots/    one slim, dated snapshot per build (the changelog and coverage history are built from these)
```

## Data-quality issue classes

The pipeline records every uncertainty rather than silently guessing. The
machine-generated ledger is [`DATA_QUALITY.md`](./DATA_QUALITY.md); this section
explains the *classes* so they can be fixed deliberately.

| Class | Cause | Impact | Fix |
| --- | --- | --- | --- |
| `README_NO_REPO` | Project listed only by a website URL (closed-source apps, hosted services). | No dependency edges are possible; the node is context-only. | Accepted by design for closed source. For open projects, add a repo override. GitHub org pages are typed `org` and do not warn. |
| `README_REPO_AMBIGUOUS` | A website-first entry links code but labels either no repo or several distinct repos as its own. | The entry stays repo-less and may be skipped by section rules. | Label one project repo `[GitHub]` in awesome-cashu, or set the repo in `ontology/projects.yaml`. |
| `README_DUPLICATE_ID` | One project appears in several README sections/roles. | Entries were merged into one node. | Confirm the merge; split via `ontology/projects.yaml` if the roles are genuinely distinct. |
| Documentation-site phantom nodes | The README's "Documentation Web Sites" section links doc domains that shadow a project. | A duplicate node with no repo. | Folded into the canonical project via aliases in `ontology/projects.yaml`; keep aliases current. |
| Org-only GitHub links | `github.com/<owner>` with no repo path. | Typed as an `org` node (no `README_NO_REPO` warn). Member-repo linking is future work. | Detected in `src/ingest/readme.ts`; `org` is a first-class node type. |
| Coarse unmaintained types | The unmaintained section has generic subsections. | Type defaulted to `app`. | Low impact (sinked by `status`); refine mapping if a specific type matters. |
| Non-project README entries | Decoders, simulators, status boards, testnut mints. | Repo-less entries in those sections are skipped (no phantom nodes). | Curated `ontology/sections.yaml`; skipped entries are logged as `README_NON_PROJECT_SKIP`. Repo-backed entries in those sections are still kept. |
| NUT list drift | NUT nodes are parsed from the `cashubtc/nuts` README. | If parsing breaks, a curated fallback is used and may be stale. | The ledger flags `NUTS_FETCH_FAILED`/`NUTS_FALLBACK_USED`; regenerate each run. |
| Implementer unmatched | The spec README credits a project with a NUT, but no node matched by URL/repo/alias. | A missing compatibility edge. | Add the project or an alias; logged as `NUT_IMPLEMENTER_UNMATCHED`. |
| Identity redirects | A README/legacy URL redirects to the canonical repo (`cashubtc/cashu` → `cashubtc/nutshell`). | Two nodes for one codebase would split dependency and NUT history. | Canonicalized by `url_aliases` in `ontology/projects.yaml`; logged as `IDENTITY_REDIRECT_MERGED`. |
| Same-codebase roles | A mint or CLI wallet ships from the parent library's repo. | Without facets the role floats at the spec hub. | Declared in `ontology/facets.yaml`; `FACET_PARENT_MISSING` flags a bad parent. |
| NUT support declarations | `nut-support.yaml` is malformed or names an unknown role/NUT. | That repo's claims are dropped for the run. | `NUT_SUPPORT_PARSE_FAILED`, `NUT_SUPPORT_UNKNOWN_ROLE`, `NUT_SUPPORT_UNKNOWN_NUT`. |
| `METADATA_MISSING` | Repo metadata could not be read this run. | No metrics for that node until a later run. | Transient; the next run retries. |
| `REPO_UNAVAILABLE` | The repo is deleted, private or empty. | The node stays but is hidden in the map. | Fix or remove the awesome-cashu entry. |
| `REPO_MOVED` | The repo was renamed or transferred. | None: redirects are followed. | Update the awesome-cashu link. |
| `PACKAGE_UNMAPPED` | A dependency looks like a Cashu package nobody owns. | Probably a missing edge. | Add the publishing project, or map it in `ontology/packages.yaml`. |
| `STALE_SOURCE` | A source could not be refetched. | An expired copy was used. | Usually transient; the build fails after 3 days. |
| `PACKAGE_TARGET_MISSING` | A machine-read dependency maps to a node not in the graph. | The edge is dropped. | Add the project, or fix `ontology/packages.yaml`. |
| Monorepo attribution | One repo backs several nodes (e.g. cdk + cdk-mintd). | Metrics, dependencies and NUT claims attach to the canonical node. | Per-crate attribution is future work. |
| Stale projects hidden | Display-only rule: no commit in >1y, or marked unmaintained/archived. | Hidden in the viewer (data retained in `graph.json`). | `HIDE_AFTER_DAYS` in `site/app.js`. |
| No lockfile | The repo commits no lockfile, or one in a format not read (poetry.lock, go.sum, Podfile.lock). | `resolved_version` is absent; only the declared range is known. | Expected. package-lock.json, pnpm-lock.yaml, yarn.lock, bun.lock and Cargo.lock are read. |
| Semver `unknown` | The requirement is a git ref, path, snapshot build or unversioned image. | Lag not computed for that edge. | Expected; shown as `unknown`. |
| Semver `ahead` | Declared range is ahead of the latest *stable* release (a pre-release or unreleased major, e.g. cashu-ts v5 RC). | Not stale; the dependent is proactively on a newer line. | Expected; shown as `ahead`. Track pre-release tags if ahead-vs-behind matters within the same major. |
| Mint software unknown | `/v1/info` rarely reports the implementation. | `runs` edges are sparse; some mints attach to the spec instead of their software. | Detection is name/version heuristics; add curated mappings or mint-side reporting. |
| Mint network junk | Some NIP-87 announcements put free text in the `n` tag. | Bad `network` values. | Sanitized to mainnet/testnet/signet/regtest. A mint that answers, deals in a real unit and has no test marker is taken to be on mainnet, with an `inferred` source saying so. |
| `KNOWN_MINT_FORGOTTEN` | A remembered mint has not answered for 30 days. | It is dropped from `data/known-mints.json` and no longer probed. | A source that still lists it brings it back. |
| Relay/directory availability | Public Nostr relays or directory pages can be blocked/down (`NOSTR_UNAVAILABLE`, `DIRECTORY_UNREACHABLE`). | Fewer discovered mints that run. | Best-effort fan-in; seeds and other sources still apply. Add directories as needed. |
| `.onion` mints | Tor is not reachable without a SOCKS proxy. | Onion-only mints are skipped. | Set `NUTGRAPH_TOR_SOCKS`; CI installs and starts Tor. |
| Directory candidate noise | Directory pages link many non-mint hosts. | Extra probes (most fail `/v1/info`). | Probe is the gate; candidates are capped and cached. |

## License

[MIT](./LICENSE), for the code and for the published dataset.

## Roadmap

- **M0** scaffold, schema v1, ontology, README + NUTs ingest, skeleton graph. *(done)*
- **M1** software dependency graph: direct manifest parsing (npm/crates/pypi/go/pub)
  + GitHub dependency-graph fallback, version-aware `depends_on` with semver lag,
  repo metrics, scoring + rank/ring, `impact` release report. *(done)*
- **M2** NUT axis: `implements` edges from live-mint `/v1/info` plus the spec README. *(done)*
- **M3** mint discovery: NIP-87 relays, directory fan-in, seed list, Tor-aware `/v1/info` probing, pubkey identity. *(done)*
- **M4** static 2D radial site: spec at center, NUT ring, core/binding rings, dependency orbit, detail panel, filters, search. *(done)*
- **M5** agent files, release-impact page, publish check, linkage, and a time
  slider on the map that plays the ecosystem's growth. *(done)*
- **M5.6** changelog: what changed between nightly builds, as a page, JSON and an Atom feed. *(done)*
- **M5.5** hierarchy model: identity/redirect resolution, `facet_of` roles, curated
  tiers (core → SDK → app), per-repo `nut-support.yaml`, role-scoped `implements`
  edges. *(done)*
- **M6** Forgejo `CodeHost` adapter (git.cashu.dev), read through its API. *(done)*
