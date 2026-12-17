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

`upkg` is built into the [`up` v0.3.0](https://uplang.dev) toolchain as `up pkg` (and ships as a standalone Lockfile v3 CLI in this repository). It maps short package names to public GitHub repositories and SemVer tags through static JSON endpoints at [upkg.uplang.dev](https://upkg.uplang.dev), resolves transitive graphs into deterministic Lockfile v3 (`up.lock`) with SHA-256 content integrity hashes, preserves `[toolchain]` compiler version pins (`up = "0.3.0"`), and caches checkouts in a content-addressable store under `$UP_PKG_DIR`.

Because source code stays on GitHub and metadata is served as static JSON from CDN edge caches, package authors do not need to upload tarballs or manage registry tokens, and consumers can also pull any public or private Git repository, workspace member, or local directory directly.

<p align="center">
  <img src="./docs/assets/demo_dark.svg#gh-dark-mode-only" width="680" alt="upkg CLI workflow" />
  <img src="./docs/assets/demo_light.svg#gh-light-mode-only" width="680" alt="upkg CLI workflow" />
</p>

## Quick Start

Initialize a manifest, add dependencies, lock with SHA-256 integrity hashes, inspect the graph, and run selective version updates:

```bash
up pkg init myapp
up pin --toml 0.3.0
up pkg search web
up pkg add uplift@^0.1.0
up pkg add --dev testkit github.com/acme/testkit@^0.4.0
up pkg install
up pkg tree
up pkg check

# Selective version management, graph inspection, and auditing (up v0.3.0 `up pkg` & Lockfile v3 CLI)
up pkg outdated --all
up pkg update uplift --minor --dry-run
up pkg update uplift --patch
up pkg why common
up pkg audit --strict
up pkg tidy
```

Running `up pkg add` and `up pin --toml 0.3.0` writes the toolchain pin and dependency mapping into `upkg.toml` so remote URLs stay out of `.up` source files:

```toml
[package]
name = "myapp"
version = "0.1.0"

[toolchain]
up = "0.3.0"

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
> **Verified on isolated ephemeral GCP `n2-standard-8` (Intel Ice Lake, 8 vCPU, 31.3 GB RAM, Ubuntu 24.04.5 LTS, `us-central1-a`) — [Run #50093874425](https://github.com/KennethanCeyer/up/actions/runs/50093874425).**
> Interactive charts and raw tables are also published at [upkg.uplang.dev/benchmarks](https://upkg.uplang.dev/benchmarks) and committed in [`benchmarks/results.json`](./benchmarks/results.json).

[`benchmarks/run_benchmarks.mjs`](./benchmarks/run_benchmarks.mjs) benchmarks `upkg (-O3)` (`up pkg` native) and `upkg (v3 CLI)` head-to-head against **`pnpm`**, **`bun`**, **`uv`**, **`npm`**, **`cargo`**, and **`go mod`** across realistic multi-tier diamond/nested dependency graphs — **60 packages (4 tiers, 170 edges)** and **150 packages (5 tiers, 395 edges)** — using zero-latency local sources with real archive extraction and cryptographic verification (localhost HTTP sparse `.tar.gz` + SHA-256 + CAS hardlinks for `upkg`, localhost HTTP npm `.tgz` registry for `pnpm`/`bun`/`npm`, localhost HTTP RFC 2789 sparse `.crate` registry for `cargo`, local `file://` `GOPROXY` `.zip` for `go mod`, and local `.whl` wheelhouse for `uv`). Every number is **1 warmup + median of 5 timed runs**, with child **Peak RSS** measured via `/usr/bin/time`.

### 60-Package & 150-Package Multi-Tier Diamond Results (GCP `n2-standard-8`)

| Package Manager | 60-Pkg Warm | 60-Pkg Frozen | 60-Pkg Cold | 60-Pkg Update | 150-Pkg Warm | 150-Pkg Frozen | 150-Pkg Cold | Peak RSS (max) | `bench-core` Copies |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **`upkg (-O3)`** | **3.72 ms** | **5.96 ms** | **25.94 ms** | **5.03 ms** | **5.76 ms** | **8.81 ms** | **49.56 ms** | **8.53 MiB** (Warm: **3.23**) | **2** (`11.5 KB` unique) |
| **`upkg (v3 CLI)`** | 124.60 ms | 93.35 ms | 168.50 ms | 133.48 ms | 170.80 ms | 117.90 ms | 270.03 ms | 76.16 MiB | **2** (`58.2 KB` unique) |
| `bun` `1.4.5` | 6.80 ms | 4.25 ms | 17.52 ms | 6.24 ms | 11.94 ms | 5.96 ms | 37.56 ms | 17.12 MiB | 4 (`13.8 KB` unique) |
| `go mod` `1.22.2` | 9.76 ms | 11.87 ms | 26.73 ms | 9.09 ms | 16.19 ms | 18.06 ms | 55.85 ms | 16.67 MiB | 2 (`15.9 KB` unique) |
| `uv` `0.13.17` | 22.47 ms | 10.85 ms | 98.50 ms | 59.00 ms | 37.02 ms | 12.91 ms | 153.05 ms | 41.50 MiB | 1 (`77.6 KB` unique) |
| `cargo` `1.100.1` | 42.27 ms | 43.15 ms | 78.01 ms | 33.54 ms | 52.77 ms | 57.48 ms | 110.15 ms | 31.01 MiB | 2 (`16.5 KB` unique) |
| `pnpm` `12.29.0` | 39.21 ms | 23.92 ms | 80.38 ms | 78.91 ms | 50.09 ms | 26.96 ms | 122.56 ms | 160.31 MiB | 2 (`36.1 KB` unique) |
| `npm` `11.21.3` | 411.21 ms | 421.60 ms | 769.40 ms | 396.22 ms | 525.34 ms | 530.20 ms | 1289.55 ms | 149.20 MiB | 4 (`37.4 KB` unique) |

**Key findings:**
- **#1 overall on Warm Install, Selective Update, Memory, and Disk Deduplication:** `upkg (-O3)` beats every peer — including `bun` — on 60-pkg warm (**3.72 ms**, **1.83× faster than `bun`**), 150-pkg warm (**5.76 ms**, **2.07× faster than `bun`**), selective update (**5.03 ms**, **1.24× faster than `bun`**), Peak RSS (**3.23–8.53 MiB**, **2.0×–3.8× leaner than `bun`**, **18× leaner than `pnpm`/`npm`**), and unique disk usage (**2 copies / 11.5 KB** vs `bun`'s 4 copies / 13.8 KB).
- **Beats `go mod`, `uv`, `cargo`, `pnpm`, and `npm` across all 7 timed workloads (7/7):** With persistent HTTP/1.1 keep-alive pools, UpFlow 8-worker parallel metadata prefetch + in-process gzip/ustar extraction, FIPS 180-4 SHA-256 verification, and OS hardlink CAS materialization, cold install dropped **49×–63×** (to **25.94 ms** for 60 pkgs and **49.56 ms** for 150 pkgs — ahead of `go mod`, `cargo`, `pnpm`, `uv`, and `npm`, within 1.32×–1.48× of `bun`).
- **Full cryptographic Frozen CI verification:** `upkg (-O3)` finishes 60-pkg / 150-pkg frozen verification in **5.96 ms / 8.81 ms** (faster than `uv`, `go mod`, `pnpm`, `cargo`, and `npm`) while re-hashing every installed package file on disk with SHA-256 (`upkg-tree-v1`) in parallel.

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
