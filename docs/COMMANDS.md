# CLI Command Reference

`up pkg` (built into the [`up` v0.5.11](https://github.com/KennethanCeyer/up/releases/tag/v0.5.11) toolchain) and the standalone `upkg` CLI (`bin/upkg.mjs`) implement the `upkg` Lockfile v3 dependency management workflow with identical `manifest_hash` and SHA-256 integrity verification.

## Commands

| Command | Summary |
| --- | --- |
| `upkg init [name] [--workspace]` | Create a starter `upkg.toml` manifest (or workspace root) in the current directory. |
| `upkg search [query] [--json]` | Query the sparse package catalog at `UPKG_REGISTRY_URL`. |
| `upkg add [--dev\|--optional\|--peer\|--build] <name\|repo> [spec]` | Add a registry package, Git repository, local path, or workspace dep to `upkg.toml` and update `up.lock`. |
| `upkg remove <name>` | Remove a dependency entry from `upkg.toml` and re-lock. |
| `upkg list [--json]` | Print direct dependencies across all manifest sections. |
| `upkg install [flags]` | Resolve the full transitive dependency graph, cache checkouts into the content-addressable store, and write Lockfile v3 (`up.lock`). |
| `upkg lock [--check\|--upgrade\|--upgrade-package <pkg>\|--dry-run]` | Generate, verify, or selectively upgrade `up.lock` (like `uv lock` / `cargo generate-lockfile`). |
| `upkg sync [--frozen\|--offline\|--prod]` | Strictly synchronize packages and verify SHA-256 integrity (like `uv sync`). |
| `upkg update [pkg[@ver]...] [--patch\|--minor\|--major\|--latest\|--precise <v>\|--dry-run\|--save]` | Selectively or globally upgrade versions while keeping unrelated lockfile pins intact. |
| `upkg outdated [--all] [--json]` | Report Current, Wanted, and Latest versions for direct (or `--all` transitive) dependencies. |
| `upkg check [--no-integrity]` | Offline frozen verification of `up.lock`, `manifest_hash`, cached checkouts, and SHA-256 content hashes. |
| `upkg tree [--depth <n>] [--duplicates]` | Print the resolved dependency tree with `(*)`, `[isolated]`, `(cycle)`, `[override]`, and `[workspace]` markers. |
| `upkg why <pkg> [--json]` | Trace every dependency path from the root or workspace members to every installed version of `<pkg>`. |
| `upkg audit [--strict] [--json]` | Verify SHA-256 digests and report tampered files, missing checkouts, duplicate versions, unpinned branches, and pre-releases. |
| `upkg tidy` | Drop orphaned nodes from `up.lock` and prune unreferenced content-addressable store objects. |
| `upkg cache <dir\|ls\|verify\|prune\|clean>` | Inspect, verify SHA-256 integrity, prune, or clean `$UP_PKG_DIR`. |

## Version Locking and Updates

### Generating and Checking the Lockfile

```bash
# Resolve and write Lockfile v3 (up.lock) with SHA-256 integrity hashes
upkg install

# Check lockfile freshness in CI without writing files
upkg lock --check
upkg check
```

### Selective and Scoped Version Updates

Unlike all-or-nothing updates, `upkg update` targets specific packages and SemVer ceilings while preserving every unrelated version pin in `up.lock`:

```bash
# Inspect available patch, minor, and major upgrades
upkg outdated
upkg outdated --all

# Preview a patch-only update for one package without writing files
upkg update uplift --patch --dry-run

# Upgrade one package to the latest compatible minor release
upkg update uplift --minor

# Pin a package to an exact version (upgrade or downgrade)
upkg update uplift --precise 1.2.0
upkg update uplift@1.2.0

# Upgrade across a major version and persist the updated range into upkg.toml
upkg update uplift --major --save
```

### Install and Sync Flags

| Flag | Behavior |
| --- | --- |
| `--update` / `-u` | Ignore existing version pins in `up.lock` and re-evaluate all constraints against remote tags or registry metadata. |
| `--frozen` / `--locked` | Refuse to modify `up.lock`. Fails with a non-zero exit code if `up.lock` is missing, `manifest_hash` drifted, or resolved edges differ. |
| `--offline` | Skip all network requests. Resolves strictly from `up.lock`, cached checkouts, and cached registry metadata under `$UP_PKG_DIR`. |
| `--prod` / `--no-dev` | Skip `[dev]` and `[build]` dependencies for production container or release builds. |
| `--mvs` | Use Go-style Minimum Version Selection instead of highest-compatible SemVer selection. |
| `--strict-peers` | Turn missing or incompatible `[peer]` dependency warnings into resolution errors. |
| `--profile` | Print resolver timing and graph counters (`resolve_ms`, `edges`, `unique`, `dedupe`, `unified`, `clones`, `remote`). |

## Inspecting and Auditing the Graph

```bash
# View the resolved graph (or limit depth / highlight multi-version duplicates)
upkg tree
upkg tree --depth 2
upkg tree --duplicates

# Explain every path pulling in a package (handles diamonds, multi-version clusters, and cycles)
upkg why common

# Verify SHA-256 integrity and flag unpinned branches, pre-releases, or duplicates
upkg audit
upkg audit --strict

# Remove orphaned lockfile nodes and unreferenced CAS objects
upkg tidy
upkg cache verify
upkg cache prune
```

## Full Manifest Format (`upkg.toml`)

```toml
[package]
name = "myapp"
version = "0.1.0"
edition = "2026"
description = "HTTP service written in up"
license = "Apache-2.0"

[toolchain]
up = "0.5.11"

[workspace]
members = ["packages/*"]
exclude = ["packages/experimental"]

[workspace.dependencies]
logger = "logger@^1.0.0"

[resolution]
strategy = "highest"    # or "mvs" (Go-style Minimum Version Selection)
strict_peers = false
allow_prerelease = false

[dependencies]
uplift = "github.com/KennethanCeyer/uplift@^0.1.0"
core = "workspace:^1.0.0"
shared = "../shared"

[dev]
testkit = "github.com/acme/testkit@^0.4.0"

[optional]
simd-accel = "github.com/acme/simd-accel@^1.0.0"

[peer]
runtime = "^1.0.0"

[overrides]
common = "1.2.5"
"worker>common" = "2.0.1"
"legacy>common" = "../patched-common"
```

Dependency values support 5 forms:

1. Registry short name with optional SemVer constraint: `"uplift"` or `"uplift@^0.1.0"`.
2. Git host shorthand with optional `@ref` or `@range`: `"github.com/owner/repo@^1.2.0"`.
3. Full Git URL (`https://...`, `ssh://...`, `git@host:owner/repo.git`, `file://...`) with optional `@ref` or `@range`.
4. Relative or absolute local directory path: `"../shared"` or `"/opt/libs/shared"`.
5. Workspace protocol or inline table: `"workspace:*"`, `"workspace:^1.0.0"`, or `{ workspace = true }`.

## Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `UP_PKG_DIR` | `~/.up/pkg` | Local cache and SHA-256 content-addressable store (`store/sha256/`). |
| `UPKG_REGISTRY_URL` | `https://upkg.uplang.dev` | Base URL for `/index.json` and `/p/<name>.json`. Supports `https://`, `http://`, and `file://`. |
