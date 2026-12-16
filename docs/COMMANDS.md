# CLI Command Reference

`up pkg` and `upkg` invoke the same package manager built into the [`up`](https://github.com/KennethanCeyer/up) compiler binary. Every example below works with either `up pkg <command>` or `upkg <command>`.

## Commands

| Command | Summary |
| --- | --- |
| `up pkg init [name]` | Create a starter `upkg.toml` manifest in the current directory. |
| `up pkg search [query]` | Query the sparse package catalog at `UPKG_REGISTRY_URL`. |
| `up pkg add [--dev] <name\|repo> [spec]` | Add a registry package, Git repository, or local path to `upkg.toml` and install it. |
| `up pkg install [flags]` | Resolve the full dependency graph, fetch missing checkouts, and write `up.lock`. |
| `up pkg list` | Print direct dependencies and dev dependencies declared in `upkg.toml`. |
| `up pkg tree` | Display the resolved dependency tree from `up.lock`, including shared and isolated nodes. |
| `up pkg check` | Verify offline that `up.lock` matches `upkg.toml` and that all cached checkouts exist. |
| `up pkg remove <name>` | Remove a dependency entry from `upkg.toml`. |

## Initializing a Project

Generate `upkg.toml` with a package name, default version `0.1.0`, and empty dependency sections:

```bash
up pkg init myapp
```

If `[name]` is omitted, `up pkg init` uses the current directory name.

## Searching the Registry

Search packages by name, description, category, or topic from `GET /index.json`:

```bash
up pkg search
up pkg search web
up pkg search ml
```

Passing no query prints the full catalog.

## Adding Dependencies

`up pkg add` accepts registry short names, explicit GitHub or Git URLs, version constraints, and local paths.

```bash
# Resolve from upkg.uplang.dev/p/<name>.json
up pkg add uplift
up pkg add uplift@^0.1.0

# Add a GitHub repository directly without consulting the registry
up pkg add httpkit github.com/acme/httpkit@^1.2.0
up pkg add github.com/acme/httpkit@v1.2.5

# Add a local workspace dependency
up pkg add shared ../shared

# Add to [dev] instead of [dependencies]
up pkg add --dev testkit github.com/acme/testkit@^0.4.0
```

When a single argument matches `owner/repo` or `github.com/owner/repo`, the short alias defaults to the repository name.

## Installing and Verifying Dependencies

Run `up pkg install` to resolve transitive dependencies and synchronize `up.lock`:

```bash
up pkg install
up pkg install --update
up pkg install --frozen
up pkg install --offline
up pkg install --profile
```

### Install Flags

| Flag | Behavior |
| --- | --- |
| `--update` | Ignore existing version pins in `up.lock` and re-evaluate SemVer constraints against remote tags or registry metadata. |
| `--frozen` | Refuse to modify `up.lock`. Exits with a non-zero status if `up.lock` is missing or disagrees with `upkg.toml`. Intended for CI builds. |
| `--offline` | Skip all network requests. Resolves strictly from `up.lock` and cached checkouts under `$UP_PKG_DIR`. |
| `--profile` | Print phase timings (`resolve_tags_ms`, `fetch_cache_ms`, `lockfile_write_ms`) and graph counters (`graph_edges`, `unique_packages`, `dedupe_hits`, `semver_unifications`, `commit_collapses`, `multi_version_pkgs`, `reconcile_passes`). |

`up pkg check` is a shorthand for `up pkg install --frozen --offline`.

## Inspecting the Dependency Graph

Print the resolved graph stored in `up.lock`:

```bash
up pkg tree
```

Tree markers:

- `(*)` marks a node already expanded earlier in the tree because two or more edges share the exact same resolved package instance.
- `[isolated]` marks a package name that has more than one incompatible version or distinct repository active in the same build.
- `(cycle)` stops traversal when a package graph contains a cycle (`A -> B -> A`).

## Manifest Format (`upkg.toml`)

```toml
[package]
name = "myapp"
version = "0.1.0"
description = "HTTP service written in up"
license = "Apache-2.0"

[dependencies]
uplift = "github.com/KennethanCeyer/uplift@^0.1.0"
shared = "../shared"

[dev]
testkit = "github.com/acme/testkit@^0.4.0"
```

Dependency values support four forms:

1. Registry short name with optional SemVer constraint: `"uplift"` or `"uplift@^0.1.0"`.
2. Git host shorthand with optional `@ref` or `@range`: `"github.com/owner/repo@^1.2.0"`.
3. Full Git URL (`https://...` or `git@host:owner/repo.git`) with optional `@ref` or `@range`.
4. Relative or absolute local directory path: `"../shared"` or `"/opt/libs/shared"`.

## Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `UP_PKG_DIR` | `~/.up/pkg` | Local cache directory storing cloned package checkouts. |
| `UPKG_REGISTRY_URL` | `https://upkg.uplang.dev` | Base URL for `/index.json` and `/p/<name>.json`. Override this to use a private mirror. |
