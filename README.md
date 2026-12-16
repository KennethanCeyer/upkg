<p align="center">
  <img src="./docs/logo_dark.svg#gh-dark-mode-only" width="144" alt="upkg logo" />
  <img src="./docs/logo_light.svg#gh-light-mode-only" width="144" alt="upkg logo" />
</p>

<h1 align="center">upkg</h1>

<p align="center">
  GitHub-backed sparse package registry and dependency specification for the <a href="https://uplang.dev">up</a> programming language.
</p>

<p align="center">
  <a href="https://github.com/KennethanCeyer/upkg/actions/workflows/index.yml"><img src="https://img.shields.io/github/actions/workflow/status/KennethanCeyer/upkg/index.yml?branch=main&style=flat&label=index&labelColor=222222" alt="Index workflow" /></a>
  <a href="https://github.com/KennethanCeyer/upkg/actions/workflows/deploy-web.yml"><img src="https://img.shields.io/github/actions/workflow/status/KennethanCeyer/upkg/deploy-web.yml?branch=main&style=flat&label=web&labelColor=222222" alt="Deploy Web workflow" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/KennethanCeyer/upkg?style=flat&label=license&labelColor=222222&color=555555" alt="License" /></a>
  <a href="https://upkg.uplang.dev"><img src="https://img.shields.io/badge/registry-upkg.uplang.dev-555555?style=flat&labelColor=222222" alt="Live Registry" /></a>
</p>

<p align="center">
  <a href="https://upkg.uplang.dev">Registry</a> |
  <a href="https://upkg.uplang.dev/publish">Publish</a> |
  <a href="./docs/COMMANDS.md">Commands</a> |
  <a href="./docs/RESOLUTION.md">Resolution</a> |
  <a href="./docs/PUBLISHING.md">Publishing</a> |
  <a href="./docs/API.md">Sparse API</a>
</p>

`upkg` maps short package names to public GitHub repositories and SemVer tags through static JSON endpoints at [upkg.uplang.dev](https://upkg.uplang.dev). Inside an `up` project, `up pkg` (or its alias `upkg`) reads `upkg.toml`, resolves transitive dependencies and SemVer ranges, caches Git checkouts under `$UP_PKG_DIR`, and writes a deterministic `up.lock` graph.

Because source code stays on GitHub and metadata is served as static JSON from CDN edge caches, package authors do not need to upload tarballs or manage registry tokens, and consumers can also pull any public or private Git repository or local directory directly.

![upkg CLI workflow](./docs/assets/demo_dark.svg#gh-dark-mode-only)
![upkg CLI workflow](./docs/assets/demo_light.svg#gh-light-mode-only)

## Quick Start

Initialize a project manifest, search the registry, add a package, and verify the lockfile from any directory where the [`up`](https://github.com/KennethanCeyer/up) toolchain is installed:

```bash
up pkg init myapp
up pkg search web
up pkg add uplift@^0.1.0
up pkg add --dev testkit github.com/acme/testkit@^0.4.0
up pkg install
up pkg tree
up pkg check
```

Running `up pkg add` writes the mapping into `upkg.toml` so remote URLs stay out of `.up` source files:

```toml
[package]
name = "myapp"
version = "0.1.0"

[dependencies]
uplift = "github.com/KennethanCeyer/uplift@^0.1.0"

[dev]
testkit = "github.com/acme/testkit@^0.4.0"
```

Import the package by its short alias in `.up` code:

```up
import uplift
```

To add a repository that is not listed in the public index, or to work against a local checkout in a monorepo, pass the Git URL or directory path directly:

```bash
up pkg add httpkit github.com/acme/httpkit@^1.2.0
up pkg add shared ../shared
```

## Dependency Resolution and Multi-Version Isolation

`up pkg install` resolves the entire transitive dependency graph in breadth-first order and records explicit parent-to-child edges in Lockfile v2 (`up.lock`).

- **Transitive `[dev]` isolation**: Root `[dependencies]` and `[dev]` are installed, while `[dev]` entries inside transitive libraries are ignored.
- **Same-version and canonical deduplication**: Diamond edges targeting the same repository and version, normalized URL or path aliases (`github.com/Org/Pkg`, `https://github.com/Org/Pkg.git`, `git@github.com:Org/Pkg.git`, `../shared`), and refs resolving to the same Git commit SHA collapse to a single cached checkout, lockfile node, and compiled module.
- **SemVer 2.0 range unification**: Supports `^`, `~`, `>=`, `<=`, `>`, `<`, `=`, `*`, `.x`, compound ranges (`>=1.0.0,<2.0.0`), and strict pre-1.0 caret bounds (`^0.2.0` excludes `0.3.0`). Compatible constraints across sibling branches and tree depths intersect onto a single shared version.
- **Nested multi-version coexistence**: When incompatible versions of the same package (such as `common@v1.2.5` and `common@v2.0.0`) or same-name packages from different repositories coexist, `up.lock` keeps distinct nodes per parent edge. During compilation, the module loader resolves imports relative to the owning package so root dependencies never shadow nested requirements, and colliding top-level symbols are scoped per package instance automatically.
- **Circular package graphs**: Package-level cycles (`A -> B -> A`) terminate during resolution and compile under the multi-pass module loader.

Read the complete resolution rules, Lockfile v2 schema, and symbol isolation notes in [docs/RESOLUTION.md](./docs/RESOLUTION.md).

## Commands

| Command | Purpose |
| --- | --- |
| `up pkg init [name]` | Create `upkg.toml` in the current directory. |
| `up pkg search [query]` | Search packages indexed at `UPKG_REGISTRY_URL`. |
| `up pkg add [--dev] <name\|repo> [spec]` | Add a registry package, Git repo, or local path to `upkg.toml`. |
| `up pkg install` | Resolve transitive dependencies, cache checkouts, and update `up.lock`. |
| `up pkg install --update` | Re-evaluate SemVer constraints against remote tags or registry metadata. |
| `up pkg install --frozen` | Fail if `up.lock` is missing or out of sync with `upkg.toml`. |
| `up pkg install --offline` | Resolve strictly from `up.lock` and `$UP_PKG_DIR` without network access. |
| `up pkg install --profile` | Print phase timings, cache hit counts, and deduplication telemetry. |
| `up pkg tree` | Print the resolved dependency tree with `(*)` shared and `[isolated]` markers. |
| `up pkg check` | Offline lockfile check equivalent to `up pkg install --frozen --offline`. |
| `up pkg list` | List direct dependencies declared in `upkg.toml`. |
| `up pkg remove <name>` | Remove a dependency entry from `upkg.toml`. |

See [docs/COMMANDS.md](./docs/COMMANDS.md) for all flags, manifest syntax, and environment variables.

## Performance

Measured on a 17 package diamond and multi-version graph with 30 edges (15 intermediate packages where 12 require `common@^1.0.0` or `~1.2.0` and 3 require `common@v2.0.0`):

| Metric | `npm` (local `.tgz`) | `upkg` |
| --- | ---: | ---: |
| Cold install | 5708.6 ms | 1953.6 ms |
| Warm install (wall time) | 1839.6 ms | 13.1 ms |
| Offline / frozen verification | not applicable | 14.6 ms |
| `git ls-remote` calls on warm install | not applicable | 0 |
| Disk copies of `common` | 4 | 2 |

On a 50 package, 96 edge mixed graph, warm `up pkg install` finishes in 22.6 ms while keeping 2 disk copies of `common`, and `up check` finishes in 69.4 ms. Warm installs stay fast by checking existing `up.lock` pins before hitting remote tags, reading cached commit hashes directly from `.git/HEAD` and `.git/packed-refs`, sharing Git objects across versions with `--reference-if-able`, and reading SemVer tag lists from `/p/<name>.json`.

## Publishing a Package

1. Add `upkg.toml` at the repository root with `name`, `version`, `description`, and `license`.
2. Push a SemVer tag such as `v0.1.0` so consumers can resolve exact pins and version ranges.
3. Add the GitHub repository topic `upkg` for automatic indexing every 6 hours, submit immediately at [upkg.uplang.dev/publish](https://upkg.uplang.dev/publish), or open a pull request adding your repository to [`registry.json`](./registry.json).

Step-by-step manifest rules and private mirror instructions are covered in [docs/PUBLISHING.md](./docs/PUBLISHING.md).

## Sparse Index API and Custom Mirrors

`upkg.uplang.dev` serves static JSON from Vercel Edge CDN with CORS enabled (`Access-Control-Allow-Origin: *`) and a single serverless submission endpoint:

| Endpoint | Purpose |
| --- | --- |
| `GET /index.json` | Full sorted package catalog for `up pkg search` and the web UI. |
| `GET /p/<name>.json` | Per-package metadata including sorted `versions` tags for range resolution without `git ls-remote`. |
| `POST /api/submit` | Verifies that a public GitHub repo contains `upkg.toml` and queues the Actions indexer. |

Point `up pkg` at a self-hosted or private static mirror with `UPKG_REGISTRY_URL`:

```bash
UPKG_REGISTRY_URL=https://packages.example.com up pkg add internal-http@^1.0.0
```

Full JSON payload schemas and caching headers are documented in [docs/API.md](./docs/API.md).

## Local Development

The web registry UI under `src/` is written in `.upx` with React 19, bundled with `uptrans`, and pre-rendered into `dist/`. The indexer script (`scripts/index.mjs`) refreshes `public/index.json`, `public/p/<name>.json`, and `src/data/catalog.upx` from `registry.json` and `topic:upkg`:

```bash
npm install
npm run index
npm run build
npm run preview
```

## Further Reading

- [CLI Command Reference](./docs/COMMANDS.md)
- [Dependency Resolution, Deduplication, and Multi-Version Isolation](./docs/RESOLUTION.md)
- [Publishing a Package](./docs/PUBLISHING.md)
- [Sparse Index API and Indexer Specification](./docs/API.md)

## License

Apache-2.0. See [LICENSE](./LICENSE).
