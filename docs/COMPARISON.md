# Cross-Ecosystem Feature Comparison

`upkg` draws directly from proven dependency management designs across 7 ecosystems: `uv` (Python), `Cargo` (Rust), `pnpm` and `Yarn` (JavaScript/TypeScript), `go.mod` / `go.sum` (Go), `NuGet` (.NET), and `Gradle` (JVM). This matrix summarizes how `upkg` maps onto each capability, including where ecosystems make different trade-offs.

## Feature Matrix

| Capability | `upkg` | `uv` | `Cargo` | `pnpm` | `Yarn` | `go.mod` | `NuGet` | `Gradle` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Deterministic lockfile | `up.lock` (v3) | `uv.lock` | `Cargo.lock` | `pnpm-lock.yaml` | `yarn.lock` | `go.mod` + `go.sum` | `packages.lock.json` | `gradle.lockfile` |
| Content integrity hash | SHA-256 tree (`sha256:...`) | SHA-256 wheel/sdist | SHA-256 crate | SHA-512 SRI | SHA-512 / checksum | SHA-256 (`h1:...`) | SHA-512 | SHA-256 / PGP |
| Manifest drift detection | `manifest_hash` + `--frozen` | `uv lock --check` | `--locked` | `--frozen-lockfile` | `--immutable` | `go mod tidy -diff` | `--locked-mode` | `--locked-deps` |
| Default resolution strategy | Highest compatible | Highest compatible (PubGrub) | Highest compatible | Highest compatible | Highest compatible | Minimum Version Selection (MVS) | Nearest-wins / lowest | Highest conflict resolution |
| Optional MVS strategy | `--mvs` / `[resolution]` | `--resolution lowest` | No (manual pins) | No | No | Built-in default | Lowest by default | No |
| Nested multi-version coexistence | Yes (isolated per parent edge) | No (single version per venv) | Yes (per SemVer major) | Yes (strict `.pnpm` store) | Yes (PnP / nested) | Yes (major path `/v2`) | No (single version per TFM) | No (single version per classpath) |
| Transitive `[dev]` isolation | Yes | Yes | Yes | Yes | Yes | Yes | Yes (`PrivateAssets`) | Yes (`testImplementation`) |
| Selective single-pkg update | `upkg update <pkg> [--patch\|--minor\|--major\|--precise]` | `uv lock --upgrade-package` | `cargo update -p --precise` | `pnpm up <pkg>` | `yarn up <pkg>` | `go get pkg@ver` | `dotnet package update` | Version catalog update |
| Outdated version report | `upkg outdated [--all]` | `uv pip list --outdated` | Plugin (`cargo-outdated`) | `pnpm outdated` | `yarn outdated` | `go list -m -u all` | `dotnet list package --outdated` | Plugin (`versions`) |
| Strict CI sync / offline check | `upkg check` / `upkg sync --frozen --offline` | `uv sync --frozen --offline` | `cargo fetch --locked --offline` | `pnpm i --frozen-lockfile --offline` | `yarn --immutable` | `go mod verify` | `dotnet restore --locked-mode` | `--offline --locked-deps` |
| Monorepo workspaces | `[workspace]` + `workspace:*` + `[workspace.dependencies]` | `[tool.uv.workspace]` | `[workspace]` + `[workspace.dependencies]` | `pnpm-workspace.yaml` + `workspace:*` | `workspaces` + `workspace:*` | `go.work` | `.sln` + `Directory.Packages.props` | `settings.gradle` + version catalogs |
| Transitive overrides / patches | `[overrides]` (global, `a>b`, local path) | `override-dependencies` | `[patch]` | `pnpm.overrides` | `resolutions` | `replace` | Central Package Management | `resolutionStrategy.force` |
| Optional & peer dependencies | `[optional]`, `[peer]` (`--strict-peers`) | Extras / optional groups | Optional features | `optionalDependencies`, `peerDependencies` | `optionalDependencies`, `peerDependencies` | No | Optional conditions | `compileOnly` / capabilities |
| Inverted graph inspection | `upkg why <pkg>` | `uv tree --invert` | `cargo tree -i` | `pnpm why <pkg>` | `yarn why <pkg>` | `go mod why` | `dotnet nuget why` | `dependencyInsight` |
| Integrity & risk audit | `upkg audit [--strict]` | External (`pip-audit`) | External (`cargo-audit`) | `pnpm audit` | `yarn npm audit` | `govulncheck` + `go mod verify` | `dotnet list --vulnerable` | Verification / plugins |
| Orphan cleanup & store GC | `upkg tidy` / `upkg cache prune` | `uv cache prune` | External (`cargo-cache`) | `pnpm store prune` | `yarn cache clean` | `go mod tidy` / `go clean -modcache` | `dotnet nuget locals` | Gradle cache GC |
| Content-addressable store | `$UP_PKG_DIR/store/sha256/` (hardlink + copy) | Hardlink / reflink cache | `~/.cargo/registry` | `~/.local/share/pnpm/store` | Global cache | `$GOMODCACHE` | `~/.nuget/packages` | `~/.gradle/caches` |
| Registry hosting model | Zero-database static JSON + GitHub repos | PyPI / simple HTTP index | crates.io sparse index | npm registry | npm registry | Git + `proxy.golang.org` | NuGet v3 JSON feeds | Maven Central / Gradle |

## Key Design Trade-Offs

1. **Git-native distribution vs tarball registries**: Because `upkg` keeps source code on GitHub and serves metadata as static JSON (`/index.json`, `/p/<name>.json`), cold installs clone Git repositories rather than unpacking prebuilt wheels or `.tgz` tarballs. That eliminates registry servers, publish tokens, and tarball upload pipelines, while slightly increasing first-time cold clone latency compared to binary wheel or `.tgz` unpackers such as `uv` or `bun`.
2. **Lockfile-first warm & frozen paths**: Once `up.lock` (v3) and `$UP_PKG_DIR` are populated, `upkg` validates active constraints directly against locked versions and SHA-256 digests without spawning remote `git ls-remote` queries.
3. **Strict nested isolation**: Unlike Python (`uv`), .NET (`NuGet`), and JVM (`Gradle`), where a single classpath or virtual environment can only host 1 version of a package name at a time, `upkg` mirrors `pnpm` and `Cargo` by isolating incompatible major versions and distinct repositories per parent edge with owner-first lookup.
4. **Selectable resolution strategy**: Most projects want the latest bug-fix releases within their SemVer bounds (`strategy = "highest"`, matching `Cargo`, `uv`, `pnpm`, and `Yarn`). Teams that prefer Go's conservative predictability can enable Go-style Minimum Version Selection (`--mvs` or `strategy = "mvs"` under `[resolution]`).
