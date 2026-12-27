# Dependency Resolution, Lockfile v3, and Multi-Version Isolation

This guide details how `upkg` resolves transitive dependency graphs, deduplicates shared packages, isolates conflicting nested versions, enforces SHA-256 content integrity, and handles workspaces, overrides, optional/peer constraints, and version updates.

## Transitive Graph Resolution

Running `upkg install` traverses the dependency graph level by level in breadth-first order starting from the root `upkg.toml` and any `[workspace]` members:

1. Root and workspace member `[dependencies]`, `[dev]` (unless `--prod`), `[build]`, and `[optional]` entries are collected.
2. Each resolved package's own `upkg.toml` is inspected for `[dependencies]`, `[optional]`, and `[peer]`.
3. Transitive `[dev]` and `[build]` sections are strictly ignored so library test dependencies never leak downstream.
4. Package cycles (`A <-> B`, `A -> B -> C -> A`, and diamonds containing cycles) are tracked by canonical package identity and terminate deterministically.
5. Cross-depth reconciliation passes re-evaluate constraints when a deeper branch introduces a narrower compatible bound (for example, root requests `common@^1.0.0` while a depth-2 package pins `common@=1.2.3`), collapsing all compatible edges onto 1 shared node (`1.2.3`).

## SemVer 2.0 Constraints and Resolution Strategies

`upkg` implements [SemVer 2.0](https://semver.org/) parsing, deterministic ASCII pre-release precedence, and range intersection:

| Syntax | Meaning | Example |
| --- | --- | --- |
| `1.2.3` or `=1.2.3` | Exact version | Matches only `1.2.3` |
| `^1.2.3` | Compatible release (`>=1.2.3, <2.0.0`) | Matches `1.9.0`, excludes `2.0.0` |
| `^0.2.3` | Strict pre-1.0 caret (`>=0.2.3, <0.3.0`) | Matches `0.2.9`, excludes `0.3.0` |
| `^0.0.3` | Patch-pinned zero version (`>=0.0.3, <0.0.4`) | Matches only `0.0.3` |
| `~1.2.3` | Patch range (`>=1.2.3, <1.3.0`) | Matches `1.2.9`, excludes `1.3.0` |
| `>=1.0.0,<2.0.0` | Compound AND (comma or space separated) | All clauses must hold |
| `1.0.0 - 2.0.0` | Inclusive hyphen range | `>=1.0.0, <=2.0.0` |
| `^1.0.0 \|\| ^2.0.0` | Disjunctive OR union | Either branch may match |
| `*`, `1.x`, `1.2.x` | Wildcard range | Matching stable releases |

Two selectable resolution strategies are supported under `[resolution]` or via CLI flag:

- **`highest` (default)**: Selects the highest SemVer tag satisfying the intersected constraints (matching `Cargo`, `uv`, `pnpm`, and `Yarn`).
- **`mvs` (`--mvs`)**: Selects the lowest SemVer tag satisfying all active constraints (matching Go's Minimum Version Selection).

## Deduplication and Nested Multi-Version Isolation

`upkg` combines 4 deduplication layers with strict isolation when versions conflict:

1. **Canonical source normalization**: `github.com/Org/Pkg`, `https://GitHub.com/Org/Pkg.git`, `git@github.com:Org/Pkg.git`, and `ssh://git@github.com/Org/Pkg.git` normalize to 1 repository key. Local paths normalize relative to the root.
2. **SemVer range unification**: Compatible sibling and cross-depth ranges intersect onto 1 shared package instance.
3. **Commit SHA collapse**: Distinct refs (such as `v1.0.0` and `v1.0.0-alias` or an unpinned default branch) resolving to the same 40-character Git commit SHA collapse onto 1 node.
4. **Content-Addressable Store (CAS)**: Materialized trees are hashed deterministically (`sha256:<hex>`) and stored once under `$UP_PKG_DIR/store/sha256/` with hardlink materialization.

When two branches require incompatible versions (such as `api` needing `common@^1.0.0`, `worker` needing `common@^2.0.0`, and `nextgen` needing `common@^3.0.0`) or same-name packages from different repositories (`github.com/org1/util` vs `github.com/org2/util`), `upkg` partitions them into separate isolated nodes per parent edge. Root dependencies never shadow nested requirements.

## Workspaces, Overrides, Optional, and Peer Dependencies

- **Workspaces (`[workspace]`)**: Expands `members` globs (`packages/*`) with `exclude` support, resolves `workspace:*` / `workspace:^` / `workspace:~` links across members, inherits `[workspace.dependencies]` version catalogs (`{ workspace = true }`), and writes 1 unified root `up.lock`.
- **Overrides (`[overrides]`)**: Supports global overrides (`common = "1.2.5"`), parent-scoped overrides (`"worker>common" = "2.0.1"`), deep chain selectors (`"app>pkgA>pkgB>common" = "1.0.0"`), and local path replacements (`"legacy>common" = "../patched-common"`). Longest matching selector wins.
- **Optional dependencies (`[optional]`)**: Installed when available and skipped cleanly with structured `OPTIONAL_SKIPPED` warnings when unavailable or unsatisfiable.
- **Peer dependencies (`[peer]`)**: Verified against the root dependency set; emits `PEER_MISSING` / `PEER_CONFLICT` warnings by default or fails hard under `--strict-peers`.

## Lockfile v3 (`up.lock`)

Lockfile v3 is shared between `up v0.5.10` (`up pkg`) and the standalone `upkg` CLI (with identical `manifest_hash` and SHA-256 content tree digests) and stays backwards-compatible with Lockfile v2 readers. Pinning `[toolchain] up = "0.5.10"` via `up pin --toml 0.5.10` is preserved cleanly across manifest edits without invalidating `manifest_hash`:

```toml
# Managed by upkg. Do not edit manually.
lockfile_version = 3
manifest_hash = "sha256:8f3c2b..."
resolution_strategy = "highest"

[root]
name = "myapp"
version = "0.1.0"
dependencies = [
  "api = github.com/acme/api@v1.0.0",
  "worker = github.com/acme/worker@v2.1.0",
]

[[package]]
id = "github.com/acme/api@v1.0.0"
name = "api"
source = "github.com/acme/api"
ref = "v1.0.0"
version = "1.0.0"
commit = "a81f2c9e..."
integrity = "sha256:4b91e7..."
path = "/home/user/.up/pkg/github.com/acme/api@v1.0.0"
scope = "prod"
direct = true
dependencies = [
  "common = github.com/acme/common@v1.2.5",
]
```

Running `upkg check` or `upkg audit` re-hashes every package tree on disk and flags any file tampering (`EINTEGRITY`), manifest drift (`EFROZEN`), missing checkout, unpinned branch, or security advisory.

## Benchmarks

See [benchmarks/run_benchmarks.mjs](../benchmarks/run_benchmarks.mjs), [benchmarks/results.json](../benchmarks/results.json), and the interactive report at [upkg.uplang.dev/benchmarks](https://upkg.uplang.dev/benchmarks) for the reproducible GCP `n2-standard-8` benchmark suite ([Run #50183536057](https://github.com/KennethanCeyer/up/actions/runs/50183536057), `up 0.4.0`) comparing `upkg (-O3)` and `upkg (v3 CLI)` against `pnpm`, `bun`, `uv`, `npm`, `cargo`, and `go mod` across realistic multi-tier graphs (1 warmup + median of 5 timed runs + Peak RSS via `/usr/bin/time`):

1. **60-package multi-tier diamond (4 tiers, 170 edges)**: Cold install (**16.26 ms**, #1 overall), warm cache install (**2.70 ms**, #1 overall), frozen/offline lockfile verify with full SHA-256 (**3.29 ms**, #1 overall), and selective update (**3.76 ms**, #1 overall)
2. **150-package nested diamond (5 tiers, 395 edges)**: Cold install (**32.48 ms**, #1 overall), warm cache install (**3.89 ms**, #1 overall), and frozen/offline lockfile verify with full SHA-256 (**5.28 ms**, #1 overall)
3. **Peak RSS memory footprint** (**3.30–8.85 MiB** for `upkg -O3`, #1 overall vs `11.7–164.3 MiB` across peers) and **physical disk deduplication** (`bench-core`: 2 copies / **11.5 KB** unique vs 4 copies in `bun`/`npm`)

See also [docs/COMPARISON.md](./COMPARISON.md) for the full cross-ecosystem feature matrix.
