<p align="center">
  <img src="./docs/logo_dark.svg#gh-dark-mode-only" width="144" alt="upkg logo" />
  <img src="./docs/logo_light.svg#gh-light-mode-only" width="144" alt="upkg logo" />
</p>

<h1 align="center">upkg</h1>

<p align="center">
  GitHub-backed sparse package registry and Lockfile v3 dependency manager for <a href="https://uplang.dev">up</a>.
</p>

<p align="center">
  <a href="https://github.com/KennethanCeyer/upkg/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/KennethanCeyer/upkg/ci.yml?branch=main&style=flat&label=ci&labelColor=222222" alt="CI workflow" /></a>
  <a href="https://github.com/KennethanCeyer/upkg/actions/workflows/index.yml"><img src="https://img.shields.io/github/actions/workflow/status/KennethanCeyer/upkg/index.yml?branch=main&style=flat&label=index&labelColor=222222" alt="Index workflow" /></a>
  <a href="https://github.com/KennethanCeyer/upkg/actions/workflows/deploy-web.yml"><img src="https://img.shields.io/github/actions/workflow/status/KennethanCeyer/upkg/deploy-web.yml?branch=main&style=flat&label=web&labelColor=222222" alt="Deploy Web workflow" /></a>
  <a href="./.github/workflows/ci.yml"><img src="https://img.shields.io/badge/coverage-%3E%3D95%25-2ea043?style=flat&labelColor=222222" alt="Test coverage >= 95%" /></a>
  <a href="./scripts/check-docstrings.mjs"><img src="https://img.shields.io/badge/docstrings-100%25-2ea043?style=flat&labelColor=222222" alt="Docstring coverage 100%" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/KennethanCeyer/upkg?style=flat&label=license&labelColor=222222&color=555555" alt="License" /></a>
  <a href="https://upkg.uplang.dev"><img src="https://img.shields.io/badge/registry-upkg.uplang.dev-555555?style=flat&labelColor=222222" alt="Live Registry" /></a>
</p>

<p align="center">
  <a href="https://upkg.uplang.dev">Registry</a> |
  <a href="https://upkg.uplang.dev/publish">Publish</a> |
  <a href="./docs/COMMANDS.md">Commands</a> |
  <a href="./docs/RESOLUTION.md">Resolution</a> |
  <a href="./docs/COMPARISON.md">Comparison</a> |
  <a href="./docs/PUBLISHING.md">Publishing</a> |
  <a href="./docs/API.md">Sparse API</a>
</p>

`upkg` is built into the [`up`](https://uplang.dev) toolchain as `up pkg` (and ships as a standalone Lockfile v3 CLI in this repository). It maps short package names to public GitHub repositories and SemVer tags through static JSON endpoints at [upkg.uplang.dev](https://upkg.uplang.dev), resolves transitive graphs into deterministic Lockfile v3 (`up.lock`) with SHA-256 content integrity hashes, and caches checkouts in a content-addressable store under `$UP_PKG_DIR`.

Because source code stays on GitHub and metadata is served as static JSON from CDN edge caches, package authors do not need to upload tarballs or manage registry tokens, and consumers can also pull any public or private Git repository, workspace member, or local directory directly.

<p align="center">
  <img src="./docs/assets/demo_dark.svg#gh-dark-mode-only" width="680" alt="upkg CLI workflow" />
  <img src="./docs/assets/demo_light.svg#gh-light-mode-only" width="680" alt="upkg CLI workflow" />
</p>

## Quick Start

Initialize a manifest, add dependencies, lock with SHA-256 integrity hashes, inspect the graph, and run selective version updates:

```bash
up pkg init myapp
up pkg search web
up pkg add uplift@^0.1.0
up pkg add --dev testkit github.com/acme/testkit@^0.4.0
up pkg install
up pkg tree
up pkg check

# Selective version management, graph inspection, and auditing (Lockfile v3 CLI)
upkg outdated --all
upkg update uplift --minor --dry-run
upkg update uplift --patch
upkg why common
upkg audit --strict
upkg tidy
```

Running `up pkg add` writes the mapping into `upkg.toml` so remote URLs stay out of `.up` source files:

```toml
[package]
name = "myapp"
version = "0.1.0"

[workspace]
members = ["packages/*"]

[dependencies]
uplift = "github.com/KennethanCeyer/uplift@^0.1.0"
core = "workspace:^1.0.0"

[dev]
testkit = "github.com/acme/testkit@^0.4.0"

[overrides]
"worker>common" = "2.0.1"
```

## Dependency Resolution, Lockfile v3, and Feature Parity

`upkg` combines proven capabilities from `uv`, `Cargo`, `pnpm`, `Yarn`, `go.mod`, `NuGet`, and `Gradle` (see the full matrix in [docs/COMPARISON.md](./docs/COMPARISON.md)):

- **Deterministic Lockfile v3 (`up.lock`) with SHA-256 integrity**: Records `manifest_hash`, `resolution_strategy`, `[overrides]` snapshots, explicit parent-to-child edges, and deterministic SHA-256 content tree digests (`sha256:...`). `upkg check` and `upkg audit` verify both manifest drift (`EFROZEN`) and on-disk tampering (`EINTEGRITY`) offline.
- **Selective version updates and outdated reporting**: `upkg update [pkg[@ver]] [--patch|--minor|--major|--latest|--precise|--dry-run|--save]` updates only targeted packages while preserving all unrelated pins in `up.lock`. `upkg outdated` classifies Current, Wanted, and Latest versions across direct and transitive dependencies.
- **Nested multi-version coexistence and cross-depth unification**: Compatible SemVer 2.0 ranges (`^`, `~`, `>=`, `<=`, `>`, `<`, `=`, `*`, `.x`, hyphen ranges, `||` unions, strict pre-1.0 carets) unify across sibling branches and tree depths. Incompatible major versions (`v1`, `v2`, `v3`) and same-name packages from different repositories stay strictly isolated per parent edge so root dependencies never shadow nested requirements.
- **Selectable resolution strategy (`highest` or `--mvs`)**: Defaults to highest-compatible resolution (like `Cargo`, `uv`, `pnpm`, and `Yarn`), with optional Go-style Minimum Version Selection (`--mvs` or `[resolution] strategy = "mvs"`).
- **Workspaces, scoped overrides, optional, and peer dependencies**: Monorepo `[workspace]` globs with `workspace:*` / `[workspace.dependencies]` catalogs, scoped `[overrides]` (`parent>child` and local path patches), graceful `[optional]` fallback, and `[peer]` validation (`--strict-peers`).
- **Graph diagnostics and content-addressable store**: `upkg why <pkg>` traces every path across diamonds, multi-version clusters, and cycles; `upkg tidy` and `upkg cache` prune orphaned lockfile nodes and unreferenced hardlink CAS objects under `$UP_PKG_DIR/store/sha256/`.

Read the complete resolution rules and Lockfile v3 schema in [docs/RESOLUTION.md](./docs/RESOLUTION.md).

## Commands

| Command | Purpose |
| --- | --- |
| `upkg init [name] [--workspace]` | Create `upkg.toml` (or workspace root) in the current directory |
| `upkg search [query]` | Search packages indexed at `UPKG_REGISTRY_URL` |
| `upkg add [--dev\|--optional\|--peer\|--build] <name\|repo> [spec]` | Add a registry package, Git repo, workspace dep, or local path |
| `upkg install [--update\|--frozen\|--offline\|--prod\|--mvs\|--strict-peers]` | Resolve transitive dependencies, ingest into CAS, and write `up.lock` |
| `upkg lock [--check\|--upgrade\|--upgrade-package <pkg>\|--dry-run]` | Generate, verify, or selectively upgrade `up.lock` |
| `upkg sync [--frozen\|--offline\|--prod]` | Strictly sync dependencies and verify SHA-256 content integrity |
| `upkg update [pkg[@ver]] [--patch\|--minor\|--major\|--precise\|--save]` | Selectively upgrade versions without churning unrelated pins |
| `upkg outdated [--all]` | Compare Current, Wanted, and Latest versions |
| `upkg tree [--depth N] [--duplicates]` | Print the resolved dependency graph |
| `upkg why <pkg>` | Trace every dependency path to every installed version of `<pkg>` |
| `upkg check` / `upkg audit [--strict]` | Verify offline lockfile consistency, SHA-256 digests, and graph health |
| `upkg tidy` / `upkg cache <dir\|ls\|verify\|prune\|clean>` | Drop orphaned nodes and manage the local CAS cache |

See [docs/COMMANDS.md](./docs/COMMANDS.md) for every flag, exit code, and environment variable.

## Performance

> [!NOTE]
> **Reproducible multi-scenario benchmark harness:** [`benchmarks/run_benchmarks.mjs`](./benchmarks/run_benchmarks.mjs) compares `upkg` (`up pkg` native CLI and `upkg` Lockfile v3 CLI) against peer package managers across 6 standardized local scenarios (17-package multi-version diamond cold/warm/frozen, 50-package / 96-edge graph, selective single-package update, 6-member workspace sync, and physical disk copies of `common`). Run `npm run bench` locally or dispatch the ephemeral GCP `n2-standard-8` workflow.

![upkg Dependency Resolution & Install Benchmarks](./docs/assets/bench_install_dark.svg#gh-dark-mode-only)
![upkg Dependency Resolution & Install Benchmarks](./docs/assets/bench_install_light.svg#gh-light-mode-only)

![upkg Multi-Scenario Benchmarks](./docs/assets/bench_scenarios_dark.svg#gh-dark-mode-only)
![upkg Multi-Scenario Benchmarks](./docs/assets/bench_scenarios_light.svg#gh-light-mode-only)

## Sparse Index API and Custom Mirrors

The registry serves static JSON documents without an active database server:

- **`GET /index.json`**: Full catalog summary used by `up pkg search` and the web directory.
- **`GET /p/<name>.json`**: Per-package metadata, SemVer tag map, dependencies, and repository URL used by `up pkg add` / `up pkg install`.

Point `UPKG_REGISTRY_URL` at any private S3/GCS bucket, Nginx host, `file://` directory, or GitHub Pages mirror serving those 2 paths to run an air-gapped or enterprise registry. See [docs/API.md](./docs/API.md) for exact JSON schemas.

## Publishing a Package

1. Add `upkg.toml` at your repository root with `name`, `version`, `description`, and `license`.
2. Push a SemVer tag such as `v0.1.0`.
3. Add the GitHub topic `upkg` (auto-indexed every 6 hours), submit immediately at [upkg.uplang.dev/publish](https://upkg.uplang.dev/publish), or open a PR updating [`registry.json`](./registry.json).

<details>
<summary>Local development, coverage, docstring audit, and benchmarks</summary>

```bash
npm install
npm run docs:check      # Enforce 100% JSDoc docstring coverage
npm run test:coverage   # Run unit & nested scenario suite (>= 95% line/function coverage)
npm run build
npm run bench           # Run multi-candidate local benchmark suite
npm run preview
```

</details>

## Documentation

| Guide | What it covers |
| --- | --- |
| [CLI Command Reference](./docs/COMMANDS.md) | Every command, flag, manifest section (`[workspace]`, `[overrides]`, `[resolution]`), and environment variable |
| [Dependency Resolution & Lockfile v3](./docs/RESOLUTION.md) | Breadth-first resolution, SemVer 2.0 range intersection, MVS, Lockfile v3 SHA-256 schema, and isolation |
| [Cross-Ecosystem Comparison](./docs/COMPARISON.md) | Feature-by-feature matrix comparing `upkg` with `uv`, `Cargo`, `pnpm`, `Yarn`, `go.mod`, `NuGet`, and `Gradle` |
| [Publishing a Package](./docs/PUBLISHING.md) | Manifest schema, SemVer tagging, GitHub topic auto-discovery, and manual submission |
| [Sparse Index API & Custom Mirrors](./docs/API.md) | Static JSON endpoint schemas and self-hosted private registry setup |

## License

Apache-2.0. See [LICENSE](./LICENSE).
