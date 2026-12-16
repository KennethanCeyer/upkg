import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildBreadcrumbs,
  cleanBreadcrumbTitle,
  escapeAttr,
  getDefaultDownloadUrl,
  injectSeo,
  isValidUptransBinary,
} from "../scripts/build.mjs";
import {
  cmpSemVerDesc,
  dedupeAndSortPackages,
  inferCategory,
  parseSemVerTag,
  parseUpkgToml,
  sanitizePkgName,
} from "../scripts/index.mjs";
import { createPreviewServer, resolveStaticFile } from "../scripts/serve.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

test("parseUpkgToml handles LF and CRLF line endings, comments, and dependencies", () => {
  const toml = [
    "[package]",
    'name = "up.num" # inline comment',
    "version = '0.2.1'",
    'description = "Numerical arrays"',
    'license = "Apache-2.0"',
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

test("getDefaultDownloadUrl returns linux/x64 URL and empty string for darwin/arm64", () => {
  const prev1 = process.env.UPTRANS_DOWNLOAD_URL;
  const prev2 = process.env.UPX_DOWNLOAD_URL;
  delete process.env.UPTRANS_DOWNLOAD_URL;
  delete process.env.UPX_DOWNLOAD_URL;
  try {
    assert.match(getDefaultDownloadUrl("linux", "x64"), /uptrans-linux-x86_64$/);
    assert.equal(getDefaultDownloadUrl("darwin", "arm64"), "");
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
  assert.ok(totalBlocks >= 7, `expected at least 7 CodeBlock snippets across src/, found ${totalBlocks}`);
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


