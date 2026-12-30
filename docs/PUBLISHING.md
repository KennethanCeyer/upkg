# Publishing a Package

`upkg` indexes public GitHub repositories directly. Package authors keep their source code, tags, and releases on GitHub without uploading tarballs or maintaining separate registry credentials.

## 1. Create `upkg.toml`

Add an `upkg.toml` manifest at the root of your repository (or run `up pkg init`):

```toml
[package]
name = "my-lib"
version = "0.1.0"
edition = "2026"
description = "Short summary of what your package provides"
license = "Apache-2.0"

[toolchain]
up = "0.5.16"

[dependencies]
```

You can also run `up pin --toml 0.5.16` (introduced in `up v0.3.0`) to write or update the `[toolchain]` table automatically.

### Package Fields

| Field | Required | Notes |
| --- | --- | --- |
| `name` | Yes | Lowercase package identifier used in `up pkg add <name>` and `/p/<name>.json`. |
| `version` | Yes | SemVer 2.0 version string such as `0.1.0`. |
| `description` | Recommended | Shown in `up pkg search` and on `upkg.uplang.dev`. Falls back to the GitHub repository description when omitted. |
| `license` | Recommended | SPDX identifier such as `Apache-2.0` or `MIT`. Falls back to the GitHub repository license when omitted. |
| `homepage` | Optional | Defaults to the GitHub repository homepage or repository URL. |
| `[toolchain] up` | Recommended | Pins the `up` compiler toolchain version (for example `"0.5.16"`), indexed into `/p/<name>.json` and preserved across `up pkg` / `upkg` manifest updates. |

Place your public `.up` library modules under `src/` or at the repository root so downstream callers can import them by package name (`import my-lib` or `import submod from my-lib`).

## 2. Tag a SemVer Release

Create and push a SemVer Git tag so consumers can pin exact tags or resolve ranges such as `^0.1.0`:

```bash
git tag v0.1.0
git push origin v0.1.0
```

The indexer reads all GitHub tags, sorts SemVer tags in descending order into the `versions` field of `/p/<name>.json`, and picks the highest stable SemVer tag (falling back to a GitHub release tag or default branch when no SemVer tags exist).

## 3. Register on `upkg.uplang.dev`

Choose any of the three registration paths:

### Add the `upkg` GitHub Topic

Add the topic `upkg` in your GitHub repository settings (or via `gh repo edit owner/repo --add-topic upkg`). The scheduled GitHub Actions workflow scans `topic:upkg` every 6 hours and updates the index automatically.

### Submit via Web or API

Open [upkg.uplang.dev/publish](https://upkg.uplang.dev/publish) or send a `POST` request to `/api/submit`:

```bash
curl -X POST https://upkg.uplang.dev/api/submit \
  -H "Content-Type: application/json" \
  -d '{"repo": "owner/my-lib", "category": "Tooling"}'
```

The endpoint verifies that the repository is public and contains `upkg.toml` on its default branch, then triggers the indexer workflow (or returns a pre-filled registration issue URL if dispatch tokens are not configured).

### Open a Pull Request to `registry.json`

Add an entry to [`registry.json`](../registry.json) in this repository:

```json
{ "repo": "owner/my-lib", "category": "Tooling" }
```

Supported categories are `Web`, `Runtime`, `CLI`, `GUI`, `Networking`, `Tooling`, `Math`, `Graphics`, `Audio`, and `AI/ML`.

## Updating an Existing Package

Push a new Git tag (for example `v0.2.0`) and update `version` in `upkg.toml`. The next indexer run picks up the new tag and adds it to `versions` automatically. No manual republish step is needed.

## Running a Private or Self-Hosted Mirror

Any static file server or CDN hosting `/index.json` and `/p/<name>.json` works as a custom `upkg` registry. Point the CLI at your mirror with `UPKG_REGISTRY_URL`:

```bash
UPKG_REGISTRY_URL=https://packages.example.com up pkg search
UPKG_REGISTRY_URL=https://packages.example.com up pkg add internal-http@^1.0.0
```

You can fork this repository, edit `registry.json` to list your organization's repositories, run `npm run index`, and publish `public/` to your internal static host.
