<p align="center">
  <img src="./docs/logo_dark.svg#gh-dark-mode-only" width="144" alt="upkg logo" />
  <img src="./docs/logo_light.svg#gh-light-mode-only" width="144" alt="upkg logo" />
</p>

<h1 align="center">upkg</h1>

<p align="center">
  GitHub-backed sparse package registry and dependency manager for <a href="https://uplang.dev">up</a>.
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

`upkg` is built into the [`up`](https://uplang.dev) toolchain as `up pkg` (alias `upkg`). It maps short package names to public GitHub repositories and SemVer tags through static JSON endpoints at [upkg.uplang.dev](https://upkg.uplang.dev), resolves transitive dependency graphs into deterministic Lockfile v2 (`up.lock`), and caches Git checkouts under `$UP_PKG_DIR`.

Because source code stays on GitHub and metadata is served as static JSON from CDN edge caches, package authors do not need to upload tarballs or manage registry tokens, and consumers can also pull any public or private Git repository or local directory directly.

<p align="center">
  <img src="./docs/assets/demo_dark.svg#gh-dark-mode-only" width="680" alt="upkg CLI workflow" />
  <img src="./docs/assets/demo_light.svg#gh-light-mode-only" width="680" alt="upkg CLI workflow" />
</p>

## Quick Start

`up pkg` ships with the [`up`](https://uplang.dev/install) CLI — no separate install is required. Initialize a project manifest, search the registry, add dependencies, and verify the lockfile:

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

Import the package by its short alias in `.up` code (`import uplift`). To add an unlisted Git repository or a local checkout in a monorepo, pass the Git URL or directory path directly:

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
| `up pkg init [name]` | Create `upkg.toml` in the current directory |
| `up pkg search [query]` | Search packages indexed at `UPKG_REGISTRY_URL` |
| `up pkg add [--dev] <name\|repo> [spec]` | Add a registry package, Git repo, or local path to `upkg.toml` |
| `up pkg install [--update\|--frozen\|--offline]` | Resolve transitive dependencies, cache checkouts, and update `up.lock` |
| `up pkg tree` | Print the resolved dependency graph |
| `up pkg check` | Offline lockfile verification (`--frozen --offline`) |
| `up pkg list` / `up pkg remove <name>` | Inspect or remove direct dependencies |

## Performance

> [!NOTE]
> **Benchmarking environment:** Measured on a 17-package diamond and multi-version dependency graph (30 edges) comparing `up pkg install` against `npm` with local `.tgz` tarballs. Warm installs read `up.lock` and local Git refs first, sharing Git object stores across versions.

![upkg Dependency Resolution & Install Benchmarks](./docs/assets/bench_install_dark.svg#gh-dark-mode-only)
![upkg Dependency Resolution & Install Benchmarks](./docs/assets/bench_install_light.svg#gh-light-mode-only)

| Metric | `npm` (local `.tgz`) | `upkg` |
| --- | ---: | ---: |
| Cold install | 5,708.6 ms | **1,953.6 ms** |
| Warm install | 1,839.6 ms | **13.1 ms** |
| Offline / frozen check | n/a | **14.6 ms** |
| Disk copies of `common` | 4 | **2** |

## Sparse Index API and Custom Mirrors

The registry serves static JSON documents without an active database server:

- **`GET /index.json`** — Full catalog summary used by `up pkg search` and the web directory.
- **`GET /p/<name>.json`** — Per-package metadata, SemVer tag map, dependencies, and repository URL used by `up pkg add` / `up pkg install`.

Point `UPKG_REGISTRY_URL` at any private S3/GCS bucket, Nginx host, or GitHub Pages mirror serving the same two paths to run an air-gapped or enterprise registry. See [docs/API.md](./docs/API.md) for exact JSON schemas.

## Publishing a Package

1. Add `upkg.toml` at your repository root with `name`, `version`, `description`, and `license`.
2. Push a SemVer tag such as `v0.1.0`.
3. Add the GitHub topic `upkg` (auto-indexed every 6 hours), submit immediately at [upkg.uplang.dev/publish](https://upkg.uplang.dev/publish), or open a PR updating [`registry.json`](./registry.json).

<details>
<summary>Local registry website development &amp; verification</summary>

```bash
npm install
npm run build
npm test
npm run preview
```

</details>

## Documentation

| Guide | What it covers |
| --- | --- |
| [CLI Command Reference](./docs/COMMANDS.md) | Every `up pkg` flag, exit code, environment variable (`UP_PKG_DIR`, `UPKG_REGISTRY_URL`), and CI recipe |
| [Dependency Resolution & Isolation](./docs/RESOLUTION.md) | Breadth-first resolution, SemVer 2.0 range intersection, Lockfile v2 schema, and nested symbol scoping |
| [Publishing a Package](./docs/PUBLISHING.md) | Manifest schema, SemVer tagging, GitHub topic auto-discovery, and manual submission |
| [Sparse Index API & Custom Mirrors](./docs/API.md) | Static JSON endpoint schemas and self-hosted private registry setup |

## License

Apache-2.0. See [LICENSE](./LICENSE).
