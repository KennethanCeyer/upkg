import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { castFrameAt, parseCast } from "@kennethanceyer/termrec-player";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const EXPECTED_SLUGS = [
  "quick-start",
  "installation",
  "manifest",
  "toolchain-pinning",
  "managing-dependencies",
  "semver-ranges",
  "resolution-algorithm",
  "lockfile-v3",
  "workspaces",
  "dependency-sources",
  "cache-store",
  "publishing",
  "sparse-index-api",
  "security-integrity",
  "cli-reference",
  "comparison",
  "troubleshooting",
];

test("docs v2: 17 single-concept chapters with groups, sections, outputs, and valid related links", async (t) => {
  const ssrDocsPath = path.join(rootDir, ".ssr/data/docs.js");
  if (!fs.existsSync(ssrDocsPath)) {
    t.skip(".ssr/data/docs.js not emitted yet; run `npm run build`");
    return;
  }
  const mod = await import(`${pathToFileURL(ssrDocsPath).href}?t=${Date.now()}`);
  const chapters = mod.UPKG_DOC_CHAPTERS;
  const groups = mod.UPKG_DOC_GROUPS;

  assert.equal(chapters.length, 17, `expected 17 chapters, got ${chapters.length}`);
  assert.equal(groups.length, 5);
  assert.deepEqual(
    chapters.map((c) => c.slug),
    EXPECTED_SLUGS
  );

  const slugSet = new Set(EXPECTED_SLUGS);
  let verifiedOutputCount = 0;
  let widgetCount = 0;
  let castCount = 0;

  for (const ch of chapters) {
    assert.ok(groups.includes(ch.group), `${ch.slug}: unknown group ${ch.group}`);
    assert.ok(ch.title && ch.title.length >= 4, `${ch.slug}: missing title`);
    assert.ok(ch.subtitle && ch.subtitle.length >= 10, `${ch.slug}: missing subtitle`);
    assert.ok(ch.description && ch.description.length >= 20, `${ch.slug}: missing description`);
    assert.ok(Array.isArray(ch.sections) && ch.sections.length >= 3, `${ch.slug}: needs >= 3 sections`);
    assert.ok(
      Array.isArray(ch.related) && ch.related.length >= 2 && ch.related.length <= 4,
      `${ch.slug}: needs 2-4 related docs`
    );

    for (const rel of ch.related) {
      assert.ok(slugSet.has(rel.slug), `${ch.slug}: invalid related slug ${rel.slug}`);
      assert.notEqual(rel.slug, ch.slug, `${ch.slug}: must not self-link in related docs`);
    }

    const secIds = new Set();
    for (const sec of ch.sections) {
      assert.ok(sec.id && !secIds.has(sec.id), `${ch.slug}: duplicate or missing section id ${sec.id}`);
      secIds.add(sec.id);
      assert.ok(sec.heading, `${ch.slug}/${sec.id}: missing heading`);
      if (sec.output || sec.result) verifiedOutputCount++;
      if (sec.widget) widgetCount++;
      if (sec.demo && sec.demo.cast) castCount++;
    }
  }

  assert.ok(verifiedOutputCount >= 12, `expected >= 12 verified CLI output blocks, got ${verifiedOutputCount}`);
  assert.equal(widgetCount, 2, "expected 2 live simulator widgets (semver + resolver)");
  assert.equal(castCount, 2, "expected 2 termrec .cast recordings");
});

test("docs v2: real termrec .cast recordings parse cleanly and contain real upkg output", () => {
  for (const [file, expectedToken] of [
    ["public/casts/quickstart.cast", "up.lock verified offline"],
    ["public/casts/conflict.cast", "LICENSE_DENIED"],
  ]) {
    const full = path.join(rootDir, file);
    assert.ok(fs.existsSync(full), `missing cast file ${file}`);
    const raw = fs.readFileSync(full, "utf8");
    const rec = parseCast(raw);
    assert.ok(rec.events.length >= 100, `${file}: expected >= 100 PTY events, got ${rec.events.length}`);
    assert.ok(rec.duration >= 3, `${file}: expected duration >= 3s`);
    const finalFrame = castFrameAt(rec, rec.duration);
    assert.ok(finalFrame.text.includes(expectedToken), `${file}: final frame missing "${expectedToken}"`);
    assert.ok(!finalFrame.text.includes("/tmp/"), `${file}: must not leak raw /tmp/ paths`);
    assert.equal(rec.header.theme?.name, "uplight-dark", `${file}: expected uplight-dark theme`);
    assert.equal(rec.header.theme?.bg, "#0A0C10", `${file}: expected UpLight Dark canvas bg`);
    assert.equal(rec.header.theme?.fg, "#F2F5FA", `${file}: expected UpLight Dark primary fg`);
    assert.equal(rec.header.theme?.cursor, "#6EB8FF", `${file}: expected UpLight Dark cursor`);
    assert.equal(rec.header.theme?.palette?.[4], "#6EB8FF", `${file}: expected UpLight Dark ANSI 16 palette`);
  }
});

test("theme unification: global.css inherits UpLight tokens and casts/SVGs use canonical UpLight palettes", () => {
  const css = fs.readFileSync(path.join(rootDir, "src/styles/global.css"), "utf8");
  assert.doesNotMatch(css, /--code-(?:kw|str|num|cmt|type|fn|ann|prop|tag|op)\s*:/, "global.css must not override --code-* tokens");
  assert.doesNotMatch(css, /--bg-code\s*:/, "global.css must not override --bg-code");
  assert.doesNotMatch(css, /\.tok-(?:kw|str|num|cmt|type|fn|ann|prop|tag|op)\b/, "global.css must not override .tok-* classes");

  const castsUpx = fs.readFileSync(path.join(rootDir, "src/data/casts.upx"), "utf8");
  assert.doesNotMatch(castsUpx, /minimal-dark/, "casts.upx must not contain legacy minimal-dark theme");
  assert.match(castsUpx, /uplight-dark/);
  assert.match(castsUpx, /#0A0C10/);
  assert.match(castsUpx, /#F2F5FA/);

  const demoDark = fs.readFileSync(path.join(rootDir, "docs/assets/demo_dark.svg"), "utf8");
  assert.match(demoDark, /fill="#0A0C10"/);
  assert.match(demoDark, /fill="#F2F5FA"/);
  assert.match(demoDark, /fill="#6EB8FF"/);
  assert.doesNotMatch(demoDark, /fill="#000000"|#22d3ee|#22c55e|#f59e0b/i);

  const demoLight = fs.readFileSync(path.join(rootDir, "docs/assets/demo_light.svg"), "utf8");
  assert.match(demoLight, /fill="#FFFFFF"/);
  assert.match(demoLight, /fill="#0E131B"/);
  assert.match(demoLight, /fill="#1864CF"/);
  assert.doesNotMatch(demoLight, /#0891b2|#15803d|#b45309|#101216/i);
});

test("docs v2: all 17 /docs/:slug SSR pages, sidebar, ToC, Related Docs, pager, widgets, and sitemap are built", (t) => {
  const distDir = path.join(rootDir, "dist");
  if (!fs.existsSync(path.join(distDir, "docs/index.html"))) {
    t.skip("dist/docs/ not built yet; run `npm run build`");
    return;
  }

  const sitemap = fs.readFileSync(path.join(distDir, "sitemap.xml"), "utf8");
  assert.match(sitemap, /<loc>https:\/\/upkg\.uplang\.dev\/docs<\/loc>/);

  for (const slug of EXPECTED_SLUGS) {
    const htmlPath = path.join(distDir, "docs", slug, "index.html");
    assert.ok(fs.existsSync(htmlPath), `missing pre-rendered route dist/docs/${slug}/index.html`);
    const html = fs.readFileSync(htmlPath, "utf8");
    assert.match(html, /^<!doctype html>/i);
    assert.match(html, new RegExp(`<link rel="canonical" href="https://upkg\\.uplang\\.dev/docs/${slug}"`));
    assert.match(html, /"TechArticle"/);
    assert.match(html, /"BreadcrumbList"/);
    assert.match(html, /class="docs-sidebar"/);
    assert.match(html, /class="docs-toc"/);
    assert.match(html, /class="docs-related"/);
    assert.match(html, /class="docs-pager"/);
    assert.match(html, /Copy as Markdown/);
    assert.doesNotMatch(html, /&amp;(?:amp|lt|gt|quot);/);
    assert.ok(sitemap.includes(`<loc>https://upkg.uplang.dev/docs/${slug}</loc>`), `sitemap missing /docs/${slug}`);
  }

  const semverHtml = fs.readFileSync(path.join(distDir, "docs/semver-ranges/index.html"), "utf8");
  assert.match(semverHtml, /Live SemVer 2\.0 Range Evaluator/);

  const resolverHtml = fs.readFileSync(path.join(distDir, "docs/resolution-algorithm/index.html"), "utf8");
  assert.match(resolverHtml, /Interactive Dependency Resolution Simulator/);
  assert.match(resolverHtml, /termrec-player-mount/);
});
