# Sparse Index API and Indexer Specification

`upkg.uplang.dev` serves static JSON metadata from Vercel Edge CDN so package resolution requires no database or always-on backend server.

## Endpoints

| Method and Path | Cache Policy | Description |
| --- | --- | --- |
| `GET /index.json` | `s-maxage=300, stale-while-revalidate=3600` | Full sorted package catalog used by `up pkg search` and the web UI. |
| `GET /p/<name>.json` | `s-maxage=300, stale-while-revalidate=3600` | Sparse metadata for a single package, fetched by `up pkg add` and SemVer range resolution. |
| `POST /api/submit` | No cache (serverless function) | Validates a public GitHub repository and `upkg.toml`, then queues an indexer run. |

Both JSON endpoints include `Access-Control-Allow-Origin: *` so browser clients and third-party tools can query them directly.

## `GET /p/<name>.json`

Each package file contains the fields required to resolve the repository URL, default pinned spec, dependencies, and available SemVer tags without calling `git ls-remote`:

```json
{
  "name": "uplift",
  "version": "0.1.0",
  "tag": "v0.1.0",
  "versions": [
    "v0.1.0"
  ],
  "spec": "github.com/KennethanCeyer/uplift@v0.1.0",
  "repo": "github.com/KennethanCeyer/uplift",
  "owner": "KennethanCeyer",
  "repoName": "uplift",
  "homepage": "https://uplift.uplang.dev",
  "repositoryUrl": "https://github.com/KennethanCeyer/uplift",
  "description": "Zero-copy, async multi-worker web server framework written in up",
  "license": "Apache-2.0",
  "category": "Web",
  "topics": ["async", "http-server", "openapi", "uplang", "web-framework"],
  "stars": 0,
  "updatedAt": "2026-12-17",
  "defaultBranch": "main",
  "upVersion": "0.5.16",
  "toolchain": { "up": "0.5.16" },
  "dependencies": [],
  "installCmd": "up pkg add uplift",
  "directCmd": "up pkg add github.com/KennethanCeyer/uplift@v0.1.0"
}
```

### Field Notes

- `versions`: Array of SemVer Git tags sorted from newest to oldest. When `up pkg install` resolves a registry dependency with a SemVer constraint (such as `uplift@^0.1.0`), it reads `versions` directly from `/p/<name>.json` and skips remote `git ls-remote` queries.
- `spec`: Canonical Git specification with the preferred default tag (or bare repo path if no tags exist).
- `toolchain` / `upVersion`: Extracted from `[toolchain]` (for example `up = "0.5.16"`) or `[package] up_version` in the repository's `upkg.toml` when declared.
- `dependencies`: Direct `[dependencies]` entries parsed from the package's `upkg.toml`.

## `GET /index.json`

Returns an object wrapping all indexed packages sorted alphabetically by `name`:

```json
{
  "registry": "https://upkg.uplang.dev",
  "upToolchain": "0.5.16",
  "generatedAt": "2026-12-17T11:00:00.000Z",
  "count": 16,
  "packages": [
    { "name": "termrec", "version": "0.2.0", "...": "..." }
  ]
}
```

## `POST /api/submit`

Request body:

```json
{
  "repo": "owner/repo",
  "category": "Tooling"
}
```

`repo` accepts `owner/repo`, `github.com/owner/repo`, or `https://github.com/owner/repo` (with or without `.git`). `category` is optional.

Responses:

- `202 Accepted`: Repository verified and GitHub Actions `index.yml` workflow dispatched (`{ "ok": true, "queued": true, "repo": "owner/repo", "message": "..." }`).
- `200 OK`: Repository verified, returning a pre-filled registration issue URL when `UPKG_DISPATCH_TOKEN` is not configured (`{ "ok": true, "queued": false, "repo": "owner/repo", "issueUrl": "...", "message": "..." }`).
- `400 Bad Request` / `404 Not Found`: Invalid repository format, unsupported category, private repository, or missing `upkg.toml` on the default branch (`{ "ok": false, "error": "..." }`).

## Indexer Workflow

`.github/workflows/index.yml` runs on three triggers:

1. Every 6 hours (`cron: "0 */6 * * *"`).
2. On pushes to `main` touching `registry.json` or `scripts/index.mjs`.
3. On `workflow_dispatch` (triggered manually or by `POST /api/submit`).

The indexer (`scripts/index.mjs`) merges repositories listed in `registry.json` with public GitHub repositories carrying `topic:upkg`, fetches `upkg.toml`, release metadata, and Git tags, writes `public/index.json`, `public/p/<name>.json`, and `src/data/catalog.upx`, and commits changes back to `main`.
