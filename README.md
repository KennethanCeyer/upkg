<p align="center">
  <img src="./docs/logo_dark.svg#gh-dark-mode-only" width="144" alt="upkg logo" />
  <img src="./docs/logo_light.svg#gh-light-mode-only" width="144" alt="upkg logo" />
</p>

<h1 align="center">upkg</h1>

<p align="center">
  GitHub-backed sparse package index and web registry for the <a href="https://uplang.dev">up</a> programming language (<code>https://upkg.uplang.dev</code>).
</p>

## Architecture (Zero Server Cost)

- **GitHub Actions Indexer (`.github/workflows/index.yml`)**: Runs every 6 hours and on `workflow_dispatch` to scan `registry.json` and public repositories tagged with `topic:upkg`, parse `upkg.toml` and release tags, and publish static JSON files (`public/index.json`, `public/p/<name>.json`).
- **Sparse Static Index API (Vercel Edge CDN)**:
  - `GET https://upkg.uplang.dev/index.json` — full package catalog used by `up pkg search` and the browser UI.
  - `GET https://upkg.uplang.dev/p/<name>.json` — per-package metadata resolved by `up pkg add <name>`.
- **Instant Submission Endpoint (`api/submit.js`)**: Single Vercel Hobby serverless function (`POST /api/submit`) that verifies a public GitHub repository contains `upkg.toml` and dispatches the GitHub Actions indexer (configure optional `UPKG_DISPATCH_TOKEN` in Vercel project settings for automatic dispatch; otherwise returns a pre-filled registration issue link).
- **Web UI (`src/*.upx`)**: Authored in `.upx` with React 19, bundled natively with `upx web bundle`, and SSR/SEO pre-rendered into `dist/`.

## Local Development

```bash
npm install
npm run index
npm run build
npm run preview
```

## License

Apache-2.0. See [LICENSE](./LICENSE).
