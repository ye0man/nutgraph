# Contributing to nutgraph

Most contributions are corrections: a project is missing, a dependency is not
shown, a mint is not listed. nutgraph computes what it can and curates the rest,
so the first question is always *where does this fact live?* Fix it there and
the next nightly build picks it up.

## Where to fix what

| What is wrong | Where to fix it |
| --- | --- |
| A project is missing from the map | Add it to [awesome-cashu](https://github.com/cashubtc/awesome-cashu). nutgraph reads that list every night. Link the repo first, or label the repo link `[GitHub]`. |
| A project has the wrong type, name or identity; two entries are one project | [`ontology/projects.yaml`](./ontology/projects.yaml) |
| A project lives in several repos, or awesome-cashu links only its website | `repos:` in [`ontology/projects.yaml`](./ontology/projects.yaml) |
| The "try it" link or the platforms are wrong | `homepage:` and `platforms:` in [`ontology/projects.yaml`](./ontology/projects.yaml) |
| A dependency is missing because the package is not recognised | [`ontology/packages.yaml`](./ontology/packages.yaml): which project owns which package name |
| A dependency no manifest can show (a vendored copy, a git submodule) | [`overrides/edges.yaml`](./overrides/edges.yaml), with the evidence |
| NUT support is wrong or missing | `nut-support.yaml` in **the project's own repo**. See the README, "Declare your project's NUT support". |
| A protocol change is missing from "Can I drop it?", or a version is wrong | [`ontology/changes.yaml`](./ontology/changes.yaml). Find the PR and the first release tag that contains it. Do not guess a version. |
| A mint is missing | [`discovery/mints-seed.yaml`](./discovery/mints-seed.yaml), or announce it with NIP-87 |
| A library should be a core library, a binding or a facet | [`ontology/core.yaml`](./ontology/core.yaml), [`bindings.yaml`](./ontology/bindings.yaml), [`facets.yaml`](./ontology/facets.yaml) |
| Something listed in [`DATA_QUALITY.md`](./DATA_QUALITY.md) | The "suggestion" column beside it says what to change |

The rule behind the table, from the README: *if a field changes when the world
changes, compute it; if it only changes when our understanding changes, curate
it.* Stars, versions and dependencies are never edited by hand. If one is wrong,
the bug is in the code that reads it.

Do not edit generated files: `site/graph.json`, `site/data/`, `snapshots/`,
`DATA_QUALITY.md`, `data/known-mints.json`. The nightly build overwrites them.

## Checking a change

```sh
npm install
npm run typecheck
npm run lint
npm test
```

To see what a curation change does without reading all 600 repos, build a few:

```sh
# bash
NUTGRAPH_REPOS=cashubtc/cashu.me,your-org/your-repo NUTGRAPH_MINT_LIMIT=0 npm run graph
```

```powershell
# PowerShell
$env:NUTGRAPH_REPOS = "cashubtc/cashu.me,your-org/your-repo"; $env:NUTGRAPH_MINT_LIMIT = "0"; npm run graph
```

`npm run graph` and `npm run readme` print summaries. They may update local fetch caches, but leave tracked mint history and published files unchanged. `npm run build` writes the
site and a snapshot, and refuses if the result looks broken; a filtered build
will be refused, which is the publish check doing its job. Set `GITHUB_TOKEN`,
or have `gh` signed in, or you will hit GitHub's anonymous rate limit.

To look at the site:

```sh
npm run build
npx serve site
```

`npm run changes` rebuilds the changelog and the "Can I drop it?" data from the
snapshots on disk without reading any source.

## Code changes

- Every uncertainty goes in the data-quality log (`dq.add`), with a suggestion a
  maintainer can act on. Do not guess silently.
- Every edge carries where it came from (`sources`) and how sure we are
  (`confidence`). A value that was inferred says so.
- Tests do not touch the network. Stub `fetch`, or use a registry-less manager
  (`git`, `docker`) as the existing tests do.
- The schema (`src/schema.ts`) is a contract. Adding an optional field is fine.
  Removing or renaming one needs a version bump and a note in `schema.md`.
- Pull requests that change how the map looks should say what was checked in a
  browser, at desktop and phone widths.

## Reporting a problem

Open an issue. For a correction to the data there is a template that asks for
the three things needed to act on it: what is wrong, what is right, and where
that can be verified.
