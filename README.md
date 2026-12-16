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

`upkg` is built into the [`up`](https://uplang.dev) toolchain as `up pkg` (alias `upkg`). It maps short package names to public GitHub repositories and SemVer tags via static JSON endpoints at [upkg.uplang.dev](https://upkg.uplang.dev), resolves transitive dependencies into `up.lock`, and caches checkouts under `$UP_PKG_DIR` without tarball uploads or registry tokens.

![upkg CLI workflow](./docs/assets/demo_dark.svg#gh-dark-mode-only)
![upkg CLI workflow](./docs/assets/demo_light.svg#gh-light-mode-only)

## Quick Start

`up pkg` ships with the [`up`](https://uplang.dev/install) CLI — no separate install is required. Initialize a project, add packages from the registry, and verify your lockfile:

```bash
up pkg init myapp
up pkg search web
up pkg add uplift@^0.1.0
up pkg add --dev testkit github.com/acme/testkit@^0.4.0
up pkg install
up pkg tree
up pkg check
```

Dependencies live in `upkg.toml`, and you import them by short alias in `.up` code (`import uplift`):

```toml
[package]
name = "myapp"
version = "0.1.0"

[dependencies]
uplift = "github.com/KennethanCeyer/uplift@^0.1.0"

[dev]
testkit = "github.com/acme/testkit@^0.4.0"
```

You can also add any unlisted Git repository or local directory directly:

```bash
up pkg add httpkit github.com/acme/httpkit@^1.2.0
up pkg add shared ../shared
```

## Key Features

- **SemVer 2.0 & deduplication:** Unifies compatible version ranges (`^`, `~`, `>=`, `<`, `.x`) across diamond graphs into a single cached checkout and lockfile node.
- **Multi-version isolation:** Incompatible versions of the same package coexist cleanly in `up.lock` with per-package symbol isolation and relative import resolution.
- **Fast warm & offline installs:** Reads `up.lock` and local Git refs first, shares Git objects across versions, and supports `--frozen` and `--offline` for CI.
- **Custom mirrors:** Point `UPKG_REGISTRY_URL` at any private or self-hosted static JSON index.

## Commands

| Command | Purpose |
| --- | --- |
| `up pkg init [name]` | Create `upkg.toml` in the current directory |
| `up pkg search [query]` | Search packages indexed at `UPKG_REGISTRY_URL` |
| `up pkg add [--dev] <name\|repo> [spec]` | Add a registry package, Git repo, or local path |
| `up pkg install [--update\|--frozen\|--offline]` | Resolve dependencies, cache checkouts, and update `up.lock` |
| `up pkg tree` | Print the resolved dependency graph |
| `up pkg check` | Offline lockfile verification (`--frozen --offline`) |
| `up pkg list` / `up pkg remove <name>` | Inspect or remove direct dependencies |

## Performance

Measured on a 17 package diamond and multi-version graph (30 edges):

| Metric | `npm` (local `.tgz`) | `upkg` |
| --- | ---: | ---: |
| Cold install | 5708.6 ms | **1953.6 ms** |
| Warm install | 1839.6 ms | **13.1 ms** |
| Offline / frozen check | n/a | **14.6 ms** |
| Disk copies of `common` | 4 | **2** |

## Publishing a Package

1. Add `upkg.toml` at your repository root with `name`, `version`, `description`, and `license`.
2. Push a SemVer tag such as `v0.1.0`.
3. Add the GitHub topic `upkg` (auto-indexed every 6 hours), submit immediately at [upkg.uplang.dev/publish](https://upkg.uplang.dev/publish), or open a PR updating [`registry.json`](./registry.json).

## Documentation

- [CLI Command Reference](./docs/COMMANDS.md)
- [Dependency Resolution & Multi-Version Isolation](./docs/RESOLUTION.md)
- [Publishing a Package](./docs/PUBLISHING.md)
- [Sparse Index API & Custom Mirrors](./docs/API.md)

## License

Apache-2.0. See [LICENSE](./LICENSE).
