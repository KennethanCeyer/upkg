# Dependency Resolution, Deduplication, and Multi-Version Isolation

This guide describes how `up pkg` resolves transitive graphs, deduplicates shared packages, isolates conflicting nested versions, and records deterministic lockfiles.

## Transitive Graph Resolution

Running `up pkg install` traverses the dependency graph level by level in breadth-first order starting from the root `upkg.toml`:

1. Root `[dependencies]` and `[dev]` entries are collected.
2. Each resolved package's own `upkg.toml` is inspected for `[dependencies]`.
3. Transitive `[dev]` sections are ignored so test-only tooling inside libraries never leaks into downstream projects.
4. Package cycles (`A -> B -> A`) are tracked by canonical package identity and terminate without looping.

## SemVer 2.0 Constraints

`up pkg` parses [SemVer 2.0](https://semver.org/) tags (with or without a leading `v`) and evaluates ranges against published tags or the registry `versions` array:

| Syntax | Meaning | Example |
| --- | --- | --- |
| `1.2.3` or `=1.2.3` | Exact version | Matches only `1.2.3` |
| `^1.2.3` | Compatible release (`>=1.2.3, <2.0.0`) | Matches `1.9.0`, excludes `2.0.0` |
| `^0.2.3` | Strict pre-1.0 caret (`>=0.2.3, <0.3.0`) | Matches `0.2.9`, excludes `0.3.0` |
| `^0.0.3` | Patch-pinned zero version (`>=0.0.3, <0.0.4`) | Matches only `0.0.3` |
| `~1.2.3` | Patch range (`>=1.2.3, <1.3.0`) | Matches `1.2.9`, excludes `1.3.0` |
| `>=1.0.0,<2.0.0` | Compound range (comma or space separated) | All clauses must hold |
| `*` or `1.x` or `1.2.x` | Wildcard range | Highest matching stable tag |

Pre-release tags (such as `1.3.0-rc.1`) only match a range when a bound explicitly opts into a pre-release on the same `major.minor.patch` tuple.

## Deduplication Layers

`up pkg` avoids duplicate checkouts, lockfile nodes, and compiled modules through four checks:

1. **Canonical repository normalization**: `github.com/Org/Pkg`, `https://GitHub.com/Org/Pkg.git`, `git@github.com:Org/Pkg.git`, and trailing slashes normalize to one canonical repository key. Local paths such as `../shared` and `./../shared` normalize to canonical paths.
2. **Same-version diamond collapse**: When `A` and `B` both depend on `common@v1.2.0` from the same repository, `up pkg` clones it once, writes one `[[package]]` entry in `up.lock`, and compiles its `.up` sources once.
3. **SemVer range unification**: Compatible ranges across sibling branches and across tree depths are intersected before choosing a tag. For example, if root asks for `common@^1.0.0` and a nested package pins `common@v1.2.0`, a reconciliation pass unifies both edges onto `v1.2.0` instead of checking out two copies.
4. **Commit SHA collapse**: When one edge pins `@v2.0.0` and another tracks an unpinned default branch pointing at the exact same Git commit SHA, both edges merge onto one node.

Packages that share a short name (`util`) and version (`v1.0.0`) but come from different repositories (`github.com/org1/util` and `github.com/org2/util`) produce distinct canonical IDs and are never merged.

## Nested Multi-Version Coexistence

When two dependencies require incompatible versions of the same package, such as `api` needing `common@^1.0.0` (`v1.2.5`) and `worker` needing `common@^2.0.0` (`v2.0.0`), `up pkg` installs both versions side by side rather than failing or overwriting one with the other.

### Owner-First Import Lookup

During compilation, the module loader reads `up.lock` once into memory and resolves every `import` statement relative to the package that owns the importing file:

- Files inside `api` resolve `import common` to `common@v1.2.5`.
- Files inside `worker` resolve `import common` to `common@v2.0.0`.
- Nested files deep inside a package (`src/internal/net/worker.up`) walk ancestor directories to find their owning package, so a different version declared in the root `upkg.toml` never shadows a dependency's own requirement.

### Automatic Symbol Isolation

Because `up` compiles all reachable modules into one native binary, loading two versions of `common` into the same global scope would normally collide on top-level function, class, enum, and constant names.

The compiler handles this automatically:

- **Fast path**: When no package name has multiple versions and no external packages collide on top-level symbols, the loader skips rewriting completely with zero overhead.
- **Isolated path**: When multiple versions of a package or colliding same-name repositories are present, the loader scopes top-level declarations and references per package instance at the token level. Inheritance, enums, generic types such as `List<T>`, internal submodules, and braced selective imports all continue to work across isolated instances.

## Lockfile v2 (`up.lock`)

`up.lock` stores both the package inventory and the explicit edge graph in deterministic sorted order:

```toml
# Managed by upkg. Do not edit manually.
lockfile_version = 2

[root]
name = "myapp"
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
path = "/home/user/.up/pkg/github.com/acme/api@v1.0.0"
dependencies = [
  "common = github.com/acme/common@v1.2.5",
]
```

## Performance and Comparison

Measured on a dense 17 package diamond and multi-version graph (15 intermediate packages where 12 declare `common@^1.0.0` or `~1.2.0` and 3 declare `common@v2.0.0`, 30 dependency edges total):

| Metric | `npm` (local `.tgz`) | `upkg` |
| --- | ---: | ---: |
| Cold install | 5708.6 ms | 1953.6 ms |
| Warm install (wall time) | 1839.6 ms | 13.1 ms |
| Offline / frozen check | not applicable | 14.6 ms |
| Remote `git ls-remote` calls on warm install | not applicable | 0 |
| Disk copies of `common` | 4 | 2 |

On a larger 50 package, 96 edge mixed graph, warm `up pkg install` completes in 22.6 ms with 2 disk copies of `common`, and `up check` completes in 69.4 ms.

Key optimizations behind those timings:

- **Lockfile-first fast path**: Unless `--update` is passed, `up pkg` validates existing `up.lock` versions against active constraints before touching remote tags, eliminating `git ls-remote` calls on warm installs.
- **Native `.git/HEAD` inspection**: Cached Git commit hashes are read directly from `.git/HEAD`, `.git/refs`, and `.git/packed-refs` without spawning `git rev-parse` subprocesses.
- **Shared Git object clones**: Checking out a second version of an already cached repository uses `--reference-if-able --dissociate` to reuse local objects.
- **Sparse registry versions**: For registry packages, `GET /p/<name>.json` carries the sorted `versions` array so SemVer constraints resolve from CDN JSON without calling `git ls-remote`.
