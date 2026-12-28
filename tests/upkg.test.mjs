import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildBreadcrumbs,
  buildSitemapXml,
  cleanBreadcrumbTitle,
  escapeAttr,
  getBuildDateIso,
  getDefaultDownloadUrl,
  injectSeo,
  isExecutable,
  isValidUptransBinary,
  main as runBuildMain,
  resolveUpxBinary,
} from "../scripts/build.mjs";
import { auditFileDocstrings, auditProjectDocstrings, collectSourceFiles, hasPrecedingJsDoc } from "../scripts/check-docstrings.mjs";
import { verifyEntities } from "../scripts/verify-entities.mjs";
import { createTarGzFromDir, extractTarGzToCas, fetchBuffer, PackageProvider } from "../lib/provider.mjs";
import { ContentStore } from "../lib/integrity.mjs";
import { mirrorExportProject, mirrorVerify } from "../lib/operations.mjs";
import { runCli } from "../bin/upkg.mjs";
import {
  cmpSemVerDesc,
  dedupeAndSortPackages,
  discoverTopicRepos,
  fetchJson,
  fetchRaw,
  ghHeaders,
  indexRepo,
  inferCategory,
  main as runIndexMain,
  parseSemVerTag,
  parseUpkgToml,
  sanitizePkgName,
} from "../scripts/index.mjs";
import { createPreviewServer, resolveStaticFile } from "../scripts/serve.mjs";
import submitHandler, { normalizeRepo } from "../api/submit.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

test("parseUpkgToml handles LF and CRLF line endings, comments, [toolchain], and dependencies", () => {
  const toml = [
    "[package]",
    'name = "up.num" # inline comment',
    "version = '0.2.1'",
    'description = "Numerical arrays"',
    'license = "Apache-2.0"',
    'up_version = ">=0.3.0"',
    "",
    "[toolchain]",
    'up = "0.3.0"',
    "",
    "[dependencies]",
    'uplift = "github.com/KennethanCeyer/uplift@^0.1.0"',
    '"up.ml" = "github.com/KennethanCeyer/up.ml@v0.1.0"',
  ].join("\r\n");

  const parsed = parseUpkgToml(toml);
  assert.equal(parsed.name, "up.num");
  assert.equal(parsed.version, "0.2.1");
  assert.equal(parsed.description, "Numerical arrays");
  assert.equal(parsed.license, "Apache-2.0");
  assert.equal(parsed.upVersion, "0.3.0");
  assert.deepEqual(parsed.toolchain, { up: "0.3.0" });
  assert.deepEqual(parsed.dependencies, [
    { name: "uplift", spec: "github.com/KennethanCeyer/uplift@^0.1.0" },
    { name: "up.ml", spec: "github.com/KennethanCeyer/up.ml@v0.1.0" },
  ]);
});

test("cmpSemVerDesc enforces deterministic SemVer 2.0.0 ASCII ordering across OS locales", () => {
  const raw = [
    "v1.0.0-alpha",
    "v1.0.0-alpha.1",
    "v1.0.0-alpha.beta",
    "v1.0.0-beta",
    "v1.0.0-beta.2",
    "v1.0.0-beta.11",
    "v1.0.0-rc.1",
    "v1.0.0",
    "v1.0.0-Alpha", // ASCII 'A' (65) < 'a' (97), so descending puts 'a' before 'A'
    "v2.0.0",
  ];
  const sorted = raw.map(parseSemVerTag).filter(Boolean).sort(cmpSemVerDesc).map((v) => v.raw);
  assert.deepEqual(sorted, [
    "v2.0.0",
    "v1.0.0",
    "v1.0.0-rc.1",
    "v1.0.0-beta.11",
    "v1.0.0-beta.2",
    "v1.0.0-beta",
    "v1.0.0-alpha.beta",
    "v1.0.0-alpha.1",
    "v1.0.0-alpha",
    "v1.0.0-Alpha",
  ]);
});

test("sanitizePkgName and dedupeAndSortPackages prevent APFS case-insensitive collisions", () => {
  assert.equal(sanitizePkgName("Up.Num"), "up.num");
  assert.equal(sanitizePkgName("  My_Pkg-1/evil  "), "my_pkg-1evil");

  const deduped = dedupeAndSortPackages([
    { name: "FooPkg", stars: 10, repo: "github.com/a/FooPkg" },
    { name: "foopkg", stars: 99, repo: "github.com/b/foopkg" },
    { name: "up.num", stars: 10, repo: "github.com/KennethanCeyer/up.num" },
    { name: "alpha", stars: 10, repo: "github.com/KennethanCeyer/alpha" },
  ]);

  assert.equal(deduped.length, 3);
  assert.deepEqual(
    deduped.map((p) => p.name),
    ["alpha", "foopkg", "up.num"]
  );
  // First-seen (registry priority) entry wins on case-folded collision
  assert.equal(deduped.find((p) => p.name === "foopkg").repo, "github.com/a/FooPkg");
});

test("inferCategory maps official upkg categories deterministically", () => {
  assert.equal(inferCategory("Custom", [], ""), "Custom");
  assert.equal(inferCategory("", ["autograd"], ""), "AI/ML");
  assert.equal(inferCategory("", ["dsp"], ""), "Audio");
  assert.equal(inferCategory("", ["ecs"], ""), "Game");
  assert.equal(inferCategory("", ["raster"], ""), "Graphics");
  assert.equal(inferCategory("", ["ndarray"], ""), "Math");
  assert.equal(inferCategory("", ["http"], ""), "Web");
  assert.equal(inferCategory("", ["widget"], ""), "GUI");
  assert.equal(inferCategory("", ["compiler"], ""), "Runtime");
  assert.equal(inferCategory("", ["crypto"], ""), "Networking");
  assert.equal(inferCategory("", ["tui"], ""), "CLI");
  assert.equal(inferCategory("", [], "misc helper"), "Tooling");
});

test("SEO helpers escape attributes and build breadcrumbs for dotted package routes", () => {
  assert.equal(escapeAttr(`a & "b" <c>`), "a &amp; &quot;b&quot; &lt;c&gt;");
  assert.equal(cleanBreadcrumbTitle("up.num — upkg"), "up.num");

  const crumbs = buildBreadcrumbs("/p/up.num", "up.num — upkg");
  assert.equal(crumbs.itemListElement.length, 2);
  assert.equal(crumbs.itemListElement[1].name, "up.num");
  assert.equal(crumbs.itemListElement[1].item, "https://upkg.uplang.dev/p/up.num");

  const template = [
    "<title>old</title>",
    '<meta name="description" content="old" />',
    '<link rel="canonical" href="old" />',
    '<meta property="og:title" content="old" />',
    '<meta property="og:description" content="old" />',
    '<meta property="og:url" content="old" />',
    '<meta name="twitter:title" content="old" />',
    '<meta name="twitter:description" content="old" />',
    "<!--SEO_EXTRA-->",
    "<!--SSR_OUTLET-->",
  ].join("\n");

  const html = injectSeo(template, "/p/up.num", "<main>ok</main>", {
    title: "up.num — upkg",
    description: "Numerical arrays & math",
  });
  assert.match(html, /<title>up\.num — upkg<\/title>/);
  assert.match(html, /content="Numerical arrays &amp; math"/);
  assert.match(html, /"SoftwareSourceCode"/);
  assert.match(html, /<main>ok<\/main>/);
});

test("getDefaultDownloadUrl returns uptrans v0.3.11 URLs for linux/x64 and darwin/arm64, and empty string for darwin/x64", () => {
  const prev1 = process.env.UPTRANS_DOWNLOAD_URL;
  const prev2 = process.env.UPX_DOWNLOAD_URL;
  delete process.env.UPTRANS_DOWNLOAD_URL;
  delete process.env.UPX_DOWNLOAD_URL;
  try {
    assert.match(getDefaultDownloadUrl("linux", "x64"), /v0\.3\.11\/uptrans-linux-x86_64$/);
    assert.match(getDefaultDownloadUrl("darwin", "arm64"), /v0\.3\.11\/uptrans-darwin-aarch64$/);
    assert.equal(getDefaultDownloadUrl("darwin", "x64"), "");
  } finally {
    if (prev1 !== undefined) process.env.UPTRANS_DOWNLOAD_URL = prev1;
    if (prev2 !== undefined) process.env.UPX_DOWNLOAD_URL = prev2;
  }
});

test("public/index.json and public/p/*.json have zero APFS case collisions and valid SemVer tags", () => {
  const indexPath = path.join(rootDir, "public/index.json");
  const pkgDir = path.join(rootDir, "public/p");
  const indexDoc = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  assert.ok(Array.isArray(indexDoc.packages) && indexDoc.packages.length > 0);
  assert.equal(indexDoc.count, indexDoc.packages.length);

  const lowerFiles = new Set();
  for (const fname of fs.readdirSync(pkgDir)) {
    if (!fname.endsWith(".json")) continue;
    const lower = fname.toLowerCase();
    assert.equal(fname, lower, `public/p/${fname} must be lowercase for APFS safety`);
    assert.ok(!lowerFiles.has(lower), `case-insensitive collision on ${fname}`);
    lowerFiles.add(lower);
  }

  for (const pkg of indexDoc.packages) {
    assert.equal(pkg.name, sanitizePkgName(pkg.name));
    const perPkgPath = path.join(pkgDir, `${pkg.name}.json`);
    assert.ok(fs.existsSync(perPkgPath), `missing ${perPkgPath}`);
    const perPkg = JSON.parse(fs.readFileSync(perPkgPath, "utf8"));
    assert.equal(perPkg.name, pkg.name);
    assert.equal(perPkg.repo, pkg.repo);

    if (Array.isArray(pkg.versions) && pkg.versions.length > 1) {
      const parsed = pkg.versions.map(parseSemVerTag).filter(Boolean);
      const expected = [...parsed].sort(cmpSemVerDesc).map((v) => v.raw);
      assert.deepEqual(pkg.versions, expected, `versions out of SemVer order for ${pkg.name}`);
    }
  }
});

test("serve.mjs resolves dotted routes, rejects traversal & malformed URIs", async () => {
  const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), "upkg-serve-test-"));
  try {
    fs.writeFileSync(path.join(tmpDist, "index.html"), "<html>home</html>");
    fs.mkdirSync(path.join(tmpDist, "p/up.num"), { recursive: true });
    fs.writeFileSync(path.join(tmpDist, "p/up.num/index.html"), "<html>up.num</html>");
    fs.writeFileSync(path.join(tmpDist, "p/up.num.json"), '{"name":"up.num"}');

    assert.equal(resolveStaticFile(tmpDist, "/p/up.num").filePath, path.join(tmpDist, "p/up.num/index.html"));
    assert.equal(resolveStaticFile(tmpDist, "/p/up.num.json").filePath, path.join(tmpDist, "p/up.num.json"));
    assert.equal(resolveStaticFile(tmpDist, "/%2e%2e/secret.txt").status, 403);
    assert.equal(resolveStaticFile(tmpDist, "/%E0%A4%A").status, 400);

    const server = createPreviewServer(tmpDist);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    try {
      const r1 = await fetch(`http://127.0.0.1:${port}/p/up.num`);
      assert.equal(r1.status, 200);
      assert.equal(await r1.text(), "<html>up.num</html>");

      const r2 = await fetch(`http://127.0.0.1:${port}/p/up.num.json`);
      assert.equal(r2.status, 200);
      assert.equal(await r2.text(), '{"name":"up.num"}');

      const r3 = await fetch(`http://127.0.0.1:${port}/%E0%A4%A`);
      assert.equal(r3.status, 400);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    fs.rmSync(tmpDist, { recursive: true, force: true });
  }
});

test("src/**/*.upx has zero circular relative imports (prevents CJS/uptrans hydration crash)", () => {
  const srcDir = path.join(rootDir, "src");
  const files = [];
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith(".upx")) files.push(full);
    }
  }
  walk(srcDir);

  const graph = new Map();
  const importRe = /from\s+['"](\.[^'"]+)['"]/g;
  for (const f of files) {
    const content = fs.readFileSync(f, "utf8");
    const deps = [];
    for (const m of content.matchAll(importRe)) {
      const resolved = path.resolve(path.dirname(f), m[1]);
      if (fs.existsSync(resolved)) deps.push(resolved);
    }
    graph.set(f, deps);
  }

  const visiting = new Set();
  const visited = new Set();
  function dfs(node, trail) {
    if (visiting.has(node)) {
      const cycle = [...trail.slice(trail.indexOf(node)), node].map((p) => path.relative(rootDir, p));
      assert.fail(`Circular .upx import detected: ${cycle.join(" -> ")}`);
    }
    if (visited.has(node)) return;
    visiting.add(node);
    for (const dep of graph.get(node) || []) {
      dfs(dep, [...trail, node]);
    }
    visiting.delete(node);
    visited.add(node);
  }

  for (const f of files) dfs(f, []);
});

test("isValidUptransBinary rejects unrelated UPX binary packers and accepts uptrans", () => {
  const tmpBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "upkg-bin-test-"));
  try {
    const fakePacker = path.join(tmpBinDir, "upx");
    fs.writeFileSync(fakePacker, "#!/bin/sh\necho 'Ultimate Packer for eXecutables'\n", { mode: 0o755 });
    const fakeUptrans = path.join(tmpBinDir, "uptrans");
    fs.writeFileSync(fakeUptrans, "#!/bin/sh\necho 'uptrans web bundle / emit-js'\n", { mode: 0o755 });

    assert.equal(isValidUptransBinary(fakePacker), false);
    assert.equal(isValidUptransBinary(fakeUptrans), true);
  } finally {
    fs.rmSync(tmpBinDir, { recursive: true, force: true });
  }
});

test("CodeBlock snippets in src/**/*.upx never expose a Run button on host/CLI/TOML snippets", () => {
  const srcDir = path.join(rootDir, "src");
  const files = [];
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith(".upx")) files.push(full);
    }
  }
  walk(srcDir);

  const codeBlockRe = /<CodeBlock\b([\s\S]*?)\/>/g;
  let totalBlocks = 0;
  for (const f of files) {
    const content = fs.readFileSync(f, "utf8");
    for (const m of content.matchAll(codeBlockRe)) {
      totalBlocks++;
      const props = m[1];
      const hasRun = /\brunnable\b|\bonRun\b/.test(props);
      assert.equal(
        hasRun,
        false,
        `${path.relative(rootDir, f)} exposes a browser Run button on a non-sandboxed snippet: ${m[0].slice(0, 120)}`
      );
    }
  }
  assert.ok(totalBlocks >= 6, `expected at least 6 CodeBlock snippets across src/, found ${totalBlocks}`);
});

test("source CSS and wrapup styles contain zero unresolved @import directives", () => {
  const cssFiles = [path.join(rootDir, "src/styles/global.css")];
  const wrapupCss = path.join(rootDir, "node_modules/wrapup/dist/styles.css");
  if (fs.existsSync(wrapupCss)) cssFiles.push(wrapupCss);

  for (const cssPath of cssFiles) {
    const css = fs.readFileSync(cssPath, "utf8");
    const imports = [...css.matchAll(/@import\s+[^;]+;/gi)].map((m) => m[0]);
    assert.deepEqual(
      imports,
      [],
      `Unresolved @import directive found in ${path.relative(rootDir, cssPath)}: ${imports.join(", ")}`
    );
  }
});

test("built dist/ assets contain zero unresolved CSS @import, zero missing local assets, and valid MIME types", async (t) => {
  const distDir = path.join(rootDir, "dist");
  if (!fs.existsSync(path.join(distDir, "index.html"))) {
    t.skip("dist/ not built yet; run `npm run build` before validating dist/ assets");
    return;
  }

  const allFiles = [];
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else allFiles.push(full);
    }
  }
  walk(distDir);

  const cssFiles = allFiles.filter((f) => f.endsWith(".css"));
  const htmlFiles = allFiles.filter((f) => f.endsWith(".html"));
  assert.ok(cssFiles.length > 0, "expected at least one built CSS file in dist/assets/");
  assert.ok(htmlFiles.length >= 4, "expected pre-rendered HTML routes in dist/");

  // 1. Zero @import directives in built CSS bundles
  for (const cssPath of cssFiles) {
    const css = fs.readFileSync(cssPath, "utf8");
    const imports = [...css.matchAll(/@import\s+[^;]+;/gi)].map((m) => m[0]);
    assert.deepEqual(
      imports,
      [],
      `Built CSS ${path.relative(rootDir, cssPath)} contains unresolved @import: ${imports.join(", ")}`
    );
  }

  // 2. Every local href/src in built HTML resolves to an existing dist/ asset & no SSR placeholders remain
  const localAssets = new Set();
  for (const htmlPath of htmlFiles) {
    const html = fs.readFileSync(htmlPath, "utf8");
    assert.equal(html.includes("<!--SSR_OUTLET-->"), false, `Unreplaced SSR_OUTLET in ${path.relative(rootDir, htmlPath)}`);
    assert.equal(html.includes("<!--SEO_EXTRA-->"), false, `Unreplaced SEO_EXTRA in ${path.relative(rootDir, htmlPath)}`);

    for (const m of html.matchAll(/(?:href|src)="(\/[^"]+)"/g)) {
      const ref = m[1];
      if (ref.startsWith("/assets/") || /\.(?:css|js|svg|png|json|xml|txt)$/i.test(ref)) {
        const diskPath = path.join(distDir, ref.replace(/^\/+/, ""));
        assert.ok(fs.existsSync(diskPath), `Broken local asset reference ${ref} in ${path.relative(rootDir, htmlPath)}`);
        assert.ok(fs.statSync(diskPath).size > 0, `Empty local asset ${ref}`);
        localAssets.add(ref);
      }
    }
  }

  // 3. Verify preview server serves built routes and assets with HTTP 200 and correct MIME types
  const server = createPreviewServer(distDir);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const checks = [
      ["/", "text/html"],
      ["/docs", "text/html"],
      ["/publish", "text/html"],
      ["/p/up.num/", "text/html"],
      ["/p/up.num.json", "application/json"],
      ["/index.json", "application/json"],
      ["/sitemap.xml", "application/xml"],
      ...[...localAssets].map((a) => [
        a,
        a.endsWith(".css")
          ? "text/css"
          : a.endsWith(".js")
            ? "application/javascript"
            : a.endsWith(".json")
              ? "application/json"
              : a.endsWith(".svg")
                ? "image/svg+xml"
                : a.endsWith(".png")
                  ? "image/png"
                  : "",
      ]),
    ];

    for (const [reqPath, expectedMime] of checks) {
      const resp = await fetch(`http://127.0.0.1:${port}${reqPath}`);
      assert.equal(resp.status, 200, `Expected HTTP 200 for ${reqPath}, got ${resp.status}`);
      if (expectedMime) {
        const ct = resp.headers.get("content-type") || "";
        assert.ok(
          ct.includes(expectedMime),
          `Expected Content-Type containing ${expectedMime} for ${reqPath}, got ${ct}`
        );
      }
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("api/submit.js validates payloads, handles OPTIONS/405/400/404, dispatches workflow, and falls back to issue URL", async () => {
  assert.equal(normalizeRepo("https://github.com/Acme/Kit.git/"), "Acme/Kit");
  assert.equal(normalizeRepo("github.com/Acme/Kit"), "Acme/Kit");

  const makeRes = () => {
    const headers = {};
    const state = { status: 0, body: null, ended: false };
    return {
      headers,
      state,
      setHeader(k, v) {
        headers[k] = v;
      },
      status(code) {
        state.status = code;
        return {
          end() {
            state.ended = true;
            return state;
          },
          json(b) {
            state.body = b;
            return state;
          },
        };
      },
    };
  };

  // OPTIONS & GET
  const rOpt = makeRes();
  await submitHandler({ method: "OPTIONS" }, rOpt);
  assert.equal(rOpt.state.status, 204);

  const rGet = makeRes();
  await submitHandler({ method: "GET" }, rGet);
  assert.equal(rGet.state.status, 405);

  // Bad JSON, bad repo, bad category
  const rBadJson = makeRes();
  await submitHandler({ method: "POST", body: "{not-json" }, rBadJson);
  assert.equal(rBadJson.state.status, 400);

  const rBadRepo = makeRes();
  await submitHandler({ method: "POST", body: JSON.stringify({ repo: "invalid" }) }, rBadRepo);
  assert.equal(rBadRepo.state.status, 400);

  const rBadCat = makeRes();
  await submitHandler({ method: "POST", body: { repo: "acme/kit", category: "Bogus" } }, rBadCat);
  assert.equal(rBadCat.state.status, 400);

  // 404 repo not found
  const r404 = makeRes();
  await submitHandler(
    { method: "POST", body: { repo: "acme/missing", category: "Tooling" } },
    r404,
    { fetchImpl: async () => ({ ok: false }) }
  );
  assert.equal(r404.state.status, 404);

  // Private repo rejected
  const rPriv = makeRes();
  await submitHandler(
    { method: "POST", body: { repo: "acme/priv" } },
    rPriv,
    { fetchImpl: async () => ({ ok: true, json: async () => ({ private: true }) }) }
  );
  assert.equal(rPriv.state.status, 400);

  // Missing upkg.toml rejected
  const rNoToml = makeRes();
  await submitHandler(
    { method: "POST", body: { repo: "acme/notoml" } },
    rNoToml,
    {
      fetchImpl: async (url) => {
        if (url.includes("/repos/")) return { ok: true, json: async () => ({ private: false, default_branch: "main" }) };
        return { ok: false };
      },
    }
  );
  assert.equal(rNoToml.state.status, 400);

  // Valid repo without dispatch token returns 200 + prefilled issueUrl
  const rIssue = makeRes();
  await submitHandler(
    { method: "POST", body: { repo: "acme/good", category: "Web" } },
    rIssue,
    {
      dispatchToken: "",
      fetchImpl: async (url) => {
        if (url.includes("/repos/")) return { ok: true, json: async () => ({ private: false, default_branch: "main" }) };
        return { ok: true, text: async () => '[package]\nname="good"\n' };
      },
    }
  );
  assert.equal(rIssue.state.status, 200);
  assert.equal(rIssue.state.body.queued, false);
  assert.match(rIssue.state.body.issueUrl, /issues\/new/);

  // Valid repo with dispatch token returns 202 queued
  const rQueued = makeRes();
  await submitHandler(
    { method: "POST", body: { repo: "acme/good", category: "Web" } },
    rQueued,
    {
      dispatchToken: "secret-tok",
      fetchImpl: async (url) => {
        if (url.includes("/dispatches")) return { ok: true };
        if (url.includes("/repos/")) return { ok: true, json: async () => ({ private: false, default_branch: "main" }) };
        return { ok: true, text: async () => '[package]\nname="good"\n' };
      },
    }
  );
  assert.equal(rQueued.state.status, 202);
  assert.equal(rQueued.state.body.queued, true);
});

test("scripts/index.mjs end-to-end indexing pipeline handles GitHub metadata, releases, tags, and topic discovery", async () => {
  assert.equal(ghHeaders("application/json", "tok").Authorization, "Bearer tok");
  assert.equal(await fetchJson("https://example.invalid", async () => ({ ok: false })), null);
  assert.equal(await fetchRaw("https://example.invalid", async () => ({ ok: false })), "");

  const mockFetch = async (url) => {
    if (url.includes("/search/repositories")) {
      return {
        ok: true,
        json: async () => ({
          items: [
            { full_name: "acme/topicpkg", archived: false, private: false },
            { full_name: "acme/archived", archived: true, private: false },
          ],
        }),
      };
    }
    if (url.endsWith("/repos/acme/kit")) {
      return {
        ok: true,
        json: async () => ({
          private: false,
          default_branch: "main",
          description: "HTTP web framework",
          homepage: "https://kit.dev",
          license: { spdx_id: "MIT" },
          topics: ["http"],
          stargazers_count: 42,
          pushed_at: "2026-12-16T00:00:00Z",
        }),
      };
    }
    if (url.endsWith("/repos/acme/kit/releases/latest")) {
      return { ok: true, json: async () => ({ tag_name: "v1.2.0" }) };
    }
    if (url.endsWith("/repos/acme/kit/tags?per_page=100")) {
      return { ok: true, json: async () => [{ name: "v1.0.0" }, { name: "v1.1.0" }, { name: "non-semver" }] };
    }
    if (url.endsWith("/acme/kit/main/upkg.toml")) {
      return { ok: true, text: async () => '[package]\nname = "kit"\nversion = "1.2.0"\nentry = "src/mod.up"\n' };
    }
    if (url.endsWith("/repos/acme/topicpkg")) {
      return {
        ok: true,
        json: async () => ({
          private: false,
          default_branch: "main",
          description: "Topic discovered pkg",
          stargazer_count: 5,
          updated_at: "2026-12-15T00:00:00Z",
        }),
      };
    }
    if (url.endsWith("/repos/acme/topicpkg/releases/latest")) {
      return { ok: false };
    }
    if (url.endsWith("/repos/acme/topicpkg/tags?per_page=100")) {
      return { ok: true, json: async () => [{ name: "v0.1.0-alpha.1" }] };
    }
    if (url.endsWith("/acme/topicpkg/main/upkg.toml")) {
      return { ok: true, text: async () => '[package]\nname = "topicpkg"\nversion = "0.1.0"\n' };
    }
    return { ok: false };
  };

  const discovered = await discoverTopicRepos(mockFetch);
  assert.deepEqual(discovered, [{ repo: "acme/topicpkg", category: "" }]);
  assert.equal(await indexRepo({ repo: "bad" }, mockFetch), null);
  assert.equal(await indexRepo({ repo: "acme/missing" }, mockFetch), null);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "upkg-idx-test-"));
  try {
    fs.mkdirSync(path.join(tmpRoot, "public/p"), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, "public/p/stale.json"), "{}");
    fs.writeFileSync(
      path.join(tmpRoot, "registry.json"),
      JSON.stringify({ packages: [{ repo: "acme/kit", category: "" }, { repo: "acme/missing", category: "" }] })
    );
    const res = await runIndexMain({ rootDir: tmpRoot, fetchImpl: mockFetch });
    assert.equal(res.count, 2);
    assert.equal(fs.existsSync(path.join(tmpRoot, "public/p/stale.json")), false);
    assert.equal(fs.existsSync(path.join(tmpRoot, "public/p/kit.json")), true);
    assert.equal(fs.existsSync(path.join(tmpRoot, "public/index.json")), true);
    assert.equal(fs.existsSync(path.join(tmpRoot, "src/data/catalog.upx")), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("scripts/build.mjs resolves binaries, injects SEO for all route types, builds sitemap, and executes build pipeline", async () => {
  assert.equal(getBuildDateIso("1700000000"), "2023-11-14");
  assert.match(getBuildDateIso(""), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(isExecutable("/nonexistent/path/to/bin"), false);

  assert.equal(buildBreadcrumbs("/", "Home"), null);
  assert.equal(buildBreadcrumbs("/docs/resolution", "Resolution — upkg").itemListElement.length, 3);

  const template = [
    "<title>old</title>",
    '<meta name="description" content="old" />',
    '<link rel="canonical" href="old" />',
    '<meta property="og:title" content="old" />',
    '<meta property="og:description" content="old" />',
    '<meta property="og:url" content="old" />',
    '<meta name="twitter:title" content="old" />',
    '<meta name="twitter:description" content="old" />',
    "<!--SEO_EXTRA-->",
    "<!--SSR_OUTLET-->",
  ].join("\n");

  assert.match(injectSeo(template, "/", "<main/>", { title: "upkg", description: "home" }), /"WebSite"/);
  assert.match(injectSeo(template, "/docs", "<main/>", { title: "Docs", description: "docs" }), /"TechArticle"/);
  assert.match(injectSeo(template, "/publish", "<main/>", { title: "Publish", description: "pub" }), /"WebPage"/);

  const xml = buildSitemapXml([{ path: "/" }, { path: "/docs" }, { path: "/p/up.num" }], "2026-12-16");
  assert.match(xml, /<priority>1\.0<\/priority>/);
  assert.match(xml, /<priority>0\.9<\/priority>/);
  assert.match(xml, /<priority>0\.8<\/priority>/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "upkg-bld-test-"));
  try {
    // resolveUpxBinary finds valid candidate, downloads when missing, and errors when no download URL
    const validBin = path.join(tmp, "uptrans-ok");
    fs.writeFileSync(validBin, "#!/bin/sh\necho 'uptrans emit-js'\n", { mode: 0o755 });
    assert.equal(await resolveUpxBinary({ candidates: [validBin] }), validBin);

    const dlCache = path.join(tmp, "dlcache");
    const dlBin = await resolveUpxBinary({
      candidates: [path.join(tmp, "missing")],
      cacheDir: dlCache,
      platform: "linux",
      arch: "x64",
      fetchImpl: async () => ({ ok: true, arrayBuffer: async () => Buffer.from("#!/bin/sh\necho uptrans\n") }),
    });
    assert.equal(dlBin, path.join(dlCache, "uptrans"));

    await assert.rejects(
      () =>
        resolveUpxBinary({
          candidates: [path.join(tmp, "missing")],
          cacheDir: path.join(tmp, "dlcache2"),
          platform: "linux",
          arch: "x64",
          fetchImpl: async () => ({ ok: false, status: 503, statusText: "Unavailable" }),
        }),
      /Failed to download uptrans/
    );

    await assert.rejects(
      () => resolveUpxBinary({ candidates: [path.join(tmp, "missing")], platform: "darwin", arch: "x64" }),
      /not found/
    );

    // Full build main() with mocked uptrans execImpl
    const fakeRoot = path.join(tmp, "site");
    fs.mkdirSync(path.join(fakeRoot, "public/p"), { recursive: true });
    fs.writeFileSync(path.join(fakeRoot, "public/p/demo.json"), '{"name":"demo"}');
    const buildRes = await runBuildMain({
      rootDir: fakeRoot,
      resolveBinImpl: async () => validBin,
      execImpl: (_bin, args) => {
        if (args[0] === "web") {
          fs.mkdirSync(path.join(fakeRoot, "dist"), { recursive: true });
          fs.writeFileSync(path.join(fakeRoot, "dist/index.html"), template);
        } else if (args[0] === "emit-js") {
          fs.mkdirSync(path.join(fakeRoot, ".ssr"), { recursive: true });
          fs.writeFileSync(
            path.join(fakeRoot, ".ssr/ssr.js"),
            [
              'export function getPrerenderRoutes() { return [{ path: "/", title: "Home", description: "d" }, { path: "/docs", title: "Docs", description: "d" }]; }',
              'export function renderRoute(p) { return `<main>${p}</main>`; }',
            ].join("\n")
          );
        }
      },
    });
    assert.equal(buildRes.routeCount, 2);
    assert.equal(fs.existsSync(path.join(fakeRoot, "dist/p/demo.json")), true);
    assert.equal(fs.existsSync(path.join(fakeRoot, "dist/docs/index.html")), true);
    assert.equal(fs.existsSync(path.join(fakeRoot, "dist/sitemap.xml")), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("scripts/check-docstrings.mjs enforces 100% JSDoc coverage across lib/, bin/, scripts/, and api/", () => {
  const report = auditProjectDocstrings(rootDir);
  assert.equal(report.ok, true, `Docstring coverage is ${report.pct}%; missing: ${JSON.stringify(report.files.filter((f) => f.missing.length > 0))}`);
  assert.equal(report.pct, 100);
  assert.ok(collectSourceFiles(rootDir).length >= 10);

  // Verify detector accurately catches missing @fileoverview, function, class, and method JSDocs
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "upkg-doc-test-"));
  try {
    const badFile = path.join(tmp, "bad.mjs");
    fs.writeFileSync(
      badFile,
      [
        "/* non-jsdoc comment */",
        "export function undocFn() { return 1; }",
        "export class UndocClass {",
        "  undocMethod() { return 2; }",
        "}",
      ].join("\n")
    );
    const bad = auditFileDocstrings(badFile, tmp);
    assert.equal(bad.missing.length, 4);
    assert.equal(hasPrecedingJsDoc(["/* plain */", "function x() {}"], 1), false);
    assert.equal(hasPrecedingJsDoc(["/** ok */", "function x() {}"], 1), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("scripts/verify-entities.mjs verifies zero HTML entity leaks in .upx, HTML, and JS bundles", () => {
  const clean = verifyEntities({ rootDir, checkDist: true });
  assert.equal(clean.ok, true, `Entity leaks found: ${JSON.stringify(clean.issues)}`);
  assert.ok(clean.checked.upx >= 10);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "upkg-entity-test-"));
  try {
    fs.mkdirSync(path.join(tmp, "src/pages"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "dist/assets"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "src/pages/Bad.upx"), 'export func Bad() { return <td>A &amp; B</td> }\n');
    fs.writeFileSync(
      path.join(tmp, "dist/index.html"),
      '<html><body><p>A &amp;amp; B</p><script>const x = "parent&gt;child";</script></body></html>'
    );
    fs.writeFileSync(
      path.join(tmp, "dist/assets/app.js"),
      'const label = "Lockfile v3 &amp; integrity"; const dbl = "x &amp;gt; y";\n'
    );
    const bad = verifyEntities({ rootDir: tmp, checkDist: true });
    assert.equal(bad.ok, false);
    const kinds = new Set(bad.issues.map((i) => i.kind));
    assert.ok(kinds.has("raw-upx-entity"));
    assert.ok(kinds.has("double-escaped-html-entity"));
    assert.ok(kinds.has("raw-entity-in-script"));
    assert.ok(kinds.has("literal-entity-in-js-bundle"));
    assert.ok(kinds.has("double-escaped-js-entity"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sparse HTTP tarball registry, SHA-256 verification, CAS hardlinks, and offline mirror export/verify", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "upkg-tar-mirror-"));
  const pkgSrcDir = path.join(tmp, "pkg-src");
  fs.mkdirSync(path.join(pkgSrcDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(pkgSrcDir, "upkg.toml"), '[package]\nname = "tarlib"\nversion = "1.2.3"\n');
  fs.writeFileSync(path.join(pkgSrcDir, "src/mod.up"), 'func v() -> str { return "1.2.3" }\n');

  const gzBuf = createTarGzFromDir(pkgSrcDir, "package/");
  const { createHash } = await import("node:crypto");
  const sha = createHash("sha256").update(gzBuf).digest("hex");

  // Verify extractTarGzToCas rejects tampered SHA-256
  const store = new ContentStore(path.join(tmp, "cas-test"));
  assert.throws(
    () => extractTarGzToCas(gzBuf, "0".repeat(64), store, path.join(tmp, "bad-out")),
    /SHA-256 mismatch/
  );

  // Spin up local HTTP sparse registry with releases tarball
  const { default: http } = await import("node:http");
  let baseUrl = "";
  const srv = http.createServer((req, res) => {
    if (req.url === "/dl/tarlib/1.2.3.tar.gz") {
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(gzBuf.length) });
      res.end(gzBuf);
    } else if (req.url === "/p/tarlib.json") {
      const body = JSON.stringify({
        name: "tarlib",
        repo: "registry.local/tarlib",
        spec: "registry.local/tarlib@v1.2.3",
        versions: ["v1.2.3"],
        releases: {
          "v1.2.3": {
            version: "1.2.3",
            tarball: `${baseUrl}/dl/tarlib/1.2.3.tar.gz`,
            sha256: sha,
            dependencies: {},
          },
        },
      });
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)) });
      res.end(body);
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${srv.address().port}`;

  try {
    const appDir = path.join(tmp, "app");
    const cacheDir = path.join(tmp, "cache");
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, "upkg.toml"), '[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\ntarlib = "tarlib@^1.0.0"\n');

    const prov = new PackageProvider({ cacheRoot: cacheDir, registryUrl: baseUrl });
    await prov.prefetchRegistry(["tarlib"]);
    assert.ok(await fetchBuffer(`${baseUrl}/dl/tarlib/1.2.3.tar.gz`));
    assert.equal(await fetchBuffer(`${baseUrl}/dl/missing.tar.gz`), null);
    assert.equal(await fetchBuffer("http://127.0.0.1:1/unreachable"), null);
    const localGzFile = path.join(tmp, "local.tar.gz");
    fs.writeFileSync(localGzFile, gzBuf);
    assert.equal((await fetchBuffer(`file://${localGzFile}`)).length, gzBuf.length);
    assert.equal(await fetchBuffer(`file://${path.join(tmp, "nope.tar.gz")}`), null);
    assert.equal(mirrorVerify(path.join(tmp, "no-such-mirror")).ok, false);

    const outLines = [];
    const rcInstall = await runCli(["install", "--cwd", appDir, "--cache-dir", cacheDir, "--registry", baseUrl], {
      stdout: (s) => outLines.push(s),
      stderr: (s) => outLines.push(s),
    });
    assert.equal(rcInstall, 0, outLines.join("\n"));

    // Export offline mirror and verify its checksums via CLI & API
    const mirrorDir = path.join(tmp, "mirror");
    const exp = mirrorExportProject(appDir, mirrorDir);
    assert.equal(exp.packages, 1);
    assert.equal(exp.archives, 1);
    const verOk = mirrorVerify(mirrorDir);
    assert.equal(verOk.ok, true);
    assert.equal(verOk.checked, 1);

    const mirrorCliOut = [];
    assert.equal(await runCli(["mirror", "export", mirrorDir, "--cwd", appDir], { stdout: (s) => mirrorCliOut.push(s) }), 0);
    assert.equal(await runCli(["mirror", "verify", mirrorDir, "--cwd", appDir], { stdout: (s) => mirrorCliOut.push(s) }), 0);
    assert.equal(await runCli(["mirror", "bad", mirrorDir], { stderr: () => {} }), 1);

    // Tamper mirror archive and confirm mirrorVerify catches it
    fs.writeFileSync(path.join(mirrorDir, "dl/tarlib/1.2.3.tar.gz"), "corrupted");
    const verBad = mirrorVerify(mirrorDir);
    assert.equal(verBad.ok, false);
    assert.ok(verBad.errors[0].includes("SHA-256 mismatch"));
  } finally {
    await new Promise((r) => srv.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});



