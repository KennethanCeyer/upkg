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
  <a href="https://upkg.uplang.dev/benchmarks">Benchmarks</a> |
  <a href="https://upkg.uplang.dev/publish">Publish</a> |
  <a href="./docs/COMMANDS.md">Commands</a> |
  <a href="./docs/RESOLUTION.md">Resolution</a> |
  <a href="./docs/COMPARISON.md">Comparison</a> |
  <a href="./docs/PUBLISHING.md">Publishing</a> |
  <a href="./docs/API.md">Sparse API</a>
</p>

`upkg` is built into the [`up` v0.5.16](https://uplang.dev) toolchain as `up pkg` (and ships as a standalone Lockfile v3 CLI in this repository). It maps short package names to public GitHub repositories and SemVer tags through static JSON endpoints at [upkg.uplang.dev](https://upkg.uplang.dev), resolves transitive graphs into deterministic Lockfile v3 (`up.lock`) with SHA-256 content integrity hashes, preserves `[toolchain]` compiler version pins (`up = "0.5.16"`), and caches checkouts in a content-addressable store under `$UP_PKG_DIR`.

Because source code stays on GitHub and metadata is served as static JSON from CDN edge caches, package authors do not need to upload tarballs or manage registry tokens, and consumers can also pull any public or private Git repository, workspace member, or local directory directly.

<p align="center">
  <img src="./docs/assets/demo_dark.svg#gh-dark-mode-only" width="680" alt="upkg CLI workflow" />
  <img src="./docs/assets/demo_light.svg#gh-light-mode-only" width="680" alt="upkg CLI workflow" />
</p>

## Quick Start

Initialize a manifest, add dependencies, lock with SHA-256 integrity hashes, inspect the graph, and run selective version updates:

```bash
up pkg init myapp
up pin --toml 0.5.16
up pkg search web
up pkg add uplift@^0.1.0
up pkg add --dev testkit github.com/acme/testkit@^0.4.0
up pkg install
up pkg tree
up pkg check

# Selective version management, graph inspection, and auditing (up v0.5.16 `up pkg` & Lockfile v3 CLI)
up pkg outdated --all
up pkg update uplift --minor --dry-run
up pkg update uplift --patch
up pkg why common
up pkg audit --strict
up pkg tidy
```

Running `up pkg add` and `up pin --toml 0.5.16` writes the toolchain pin and dependency mapping into `upkg.toml` so remote URLs stay out of `.up` source files:

```toml
[package]
name = "myapp"
version = "0.1.0"

[toolchain]
up = "0.5.16"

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
| `upkg check` / `upkg audit [--strict] [--json]` | Verify offline lockfile consistency, SHA-256 digests, and graph health |
| `upkg mirror <export\|verify> <dir>` | Export or SHA-256-verify a self-contained air-gapped offline mirror |
| `upkg tidy` / `upkg cache <dir\|ls\|verify\|prune\|clean>` | Drop orphaned nodes and manage the local CAS cache |

See [docs/COMMANDS.md](./docs/COMMANDS.md) for every flag, exit code, and environment variable.

## Performance

> [!NOTE]
> Verified on an isolated GCP `n2-standard-8` (Intel Ice Lake, 8 vCPU, 31.3 GB RAM, Ubuntu 24.04.5 LTS, `us-central1-a`) with `up 0.4.0`, [Run #50183536057](https://github.com/KennethanCeyer/up/actions/runs/50183536057).
> Interactive charts and raw tables are also published at [upkg.uplang.dev/benchmarks](https://upkg.uplang.dev/benchmarks) and committed in [`benchmarks/results.json`](./benchmarks/results.json).

[`benchmarks/run_benchmarks.mjs`](./benchmarks/run_benchmarks.mjs) benchmarks `upkg (-O3)` (`up pkg`) and `upkg (v3 CLI)` against **`pnpm`**, **`bun`**, **`uv`**, **`npm`**, **`cargo`**, and **`go mod`** across two nested diamond dependency graphs: 60 packages (4 tiers, 170 edges) and 150 packages (5 tiers, 395 edges). All runners use local registries with real archive extraction and checksum verification. Every number is 1 warmup plus the median of 5 timed runs, with child Peak RSS measured via `/usr/bin/time`.

### 60-Package and 150-Package Diamond Results (GCP `n2-standard-8`)

| Package Manager | 60-Pkg Warm | 60-Pkg Frozen | 60-Pkg Cold | 60-Pkg Update | 150-Pkg Warm | 150-Pkg Frozen | 150-Pkg Cold | Peak RSS (Cold / Max) | `bench-core` Copies |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **`upkg (-O3)`** | **2.70 ms** | **3.29 ms** | **16.26 ms** | **3.76 ms** | **3.89 ms** | **5.28 ms** | **32.48 ms** | **5.58 / 8.85 MiB** (Warm: **3.33**) | **2** (`11.5 KB` unique) |
| **`upkg (v3 CLI)`** | 126.02 ms | 96.54 ms | 167.64 ms | 127.22 ms | 175.59 ms | 117.15 ms | 261.64 ms | 73.35 / 76.60 MiB | **2** (`58.2 KB` unique) |
| `bun` `1.4.5` | 6.28 ms | 3.88 ms | 16.67 ms | 5.56 ms | 11.62 ms | 5.29 ms | 35.01 ms | 15.68 / 17.21 MiB | 4 (`13.8 KB` unique) |
| `go mod` `1.22.2` | 9.84 ms | 10.43 ms | 24.93 ms | 8.09 ms | 15.44 ms | 17.87 ms | 53.04 ms | 15.10 / 16.86 MiB | 2 (`15.9 KB` unique) |
| `uv` `0.14.0` | 21.69 ms | 10.55 ms | 103.38 ms | 58.16 ms | 35.96 ms | 12.68 ms | 153.01 ms | 41.39 / 42.48 MiB | 1 (`73.9 KB` unique) |
| `cargo` `1.100.1` | 40.10 ms | 42.71 ms | 76.76 ms | 32.75 ms | 50.73 ms | 56.06 ms | 117.14 ms | 30.92 / 30.92 MiB | 2 (`16.5 KB` unique) |
| `pnpm` `12.29.0` | 37.98 ms | 25.12 ms | 80.48 ms | 83.53 ms | 50.84 ms | 27.39 ms | 119.33 ms | 142.60 / 164.26 MiB | 2 (`36.1 KB` unique) |
| `npm` `11.21.3` | 414.33 ms | 419.94 ms | 754.93 ms | 397.26 ms | 523.36 ms | 540.10 ms | 1261.84 ms | 122.66 / 151.48 MiB | 4 (`37.4 KB` unique) |

Summary:
- `upkg (-O3)` places first across all 8 measured workloads (7 timing scenarios plus Peak RSS), along with the smallest deduplicated disk footprint (`2` copies / `11.5 KB` unique).
- Warm installs finish in `2.70 ms` (60 packages) and `3.89 ms` (150 packages), 2.3x to 3.0x faster than `bun` and 3.6x to 4.0x faster than `go mod`, while selective updates complete in `3.76 ms`.
- Persistent HTTP/1.1 keep-alive pools, 8-worker parallel metadata prefetch, in-process gzip/ustar extraction, native SHA-256 verification, and hardlink CAS materialization bring cold installs to `16.26 ms` (60 packages) and `32.48 ms` (150 packages) and parallel frozen SHA-256 verification to `3.29 ms` and `5.28 ms`.
- Memory usage stays between `3.30 MiB` and `8.85 MiB` Peak RSS across every scenario, 2.7x lower than `go mod` and `bun` on cold install and more than 18x lower than `pnpm` and `npm`.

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
