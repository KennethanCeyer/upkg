/**
 * @fileoverview Build-time HTML entity verification guard for `upkg.uplang.dev`.
 * Ensures zero raw HTML entities in `.upx` sources and zero literal or double-escaped
 * HTML entities (`&amp;amp;`, `&amp;lt;`, `&amp;gt;`, `&amp;quot;`, `&amp;#...`, or raw
 * entity literals inside compiled JS bundles) across `dist/`.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const defaultRootDir = path.resolve(__dirname, "..");

const RAW_ENTITY_RE = /&(amp|lt|gt|quot|apos|nbsp|mdash|ndash|copy|rarr|larr|times|middot);|&#\d+;|&#x[0-9a-fA-F]+;/g;
const DOUBLE_ESCAPED_RE = /&amp;(amp|lt|gt|quot|apos|nbsp|mdash|ndash|copy|rarr|larr|times|middot|#\d+|#x[0-9a-fA-F]+);/g;

/**
 * Recursively collect all files matching one of the allowed extensions inside `dir`.
 *
 * @param {string} dir - Root directory to traverse.
 * @param {string[]} exts - Allowed lowercase file extensions (including leading dot).
 * @param {string[]} [out=[]] - Accumulator array.
 * @returns {string[]} Sorted list of absolute file paths.
 */
export function collectFilesByExt(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      collectFilesByExt(full, exts, out);
    } else if (ent.isFile() && exts.some((e) => ent.name.toLowerCase().endsWith(e))) {
      out.push(full);
    }
  }
  out.sort();
  return out;
}

/**
 * Compute 1-based line number for a character offset in text.
 *
 * @param {string} text - Full source text.
 * @param {number} index - Zero-based character index.
 * @returns {number} 1-based line number.
 */
export function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

/**
 * Verify `.upx` source files contain zero raw HTML entity escapes (such as `&amp;` or `&gt;`).
 *
 * @param {string} srcDir - Source directory containing `.upx` files.
 * @param {string} [baseDir=srcDir] - Base directory for relative path reporting.
 * @returns {Array<{file: string, line: number, token: string, kind: string}>} Violations found.
 */
export function scanUpxSources(srcDir, baseDir = srcDir) {
  const issues = [];
  for (const file of collectFilesByExt(srcDir, [".upx"])) {
    const content = fs.readFileSync(file, "utf8");
    RAW_ENTITY_RE.lastIndex = 0;
    let m;
    while ((m = RAW_ENTITY_RE.exec(content)) !== null) {
      issues.push({
        file: path.relative(baseDir, file),
        line: lineNumberAt(content, m.index),
        token: m[0],
        kind: "raw-upx-entity",
      });
    }
  }
  return issues;
}

/**
 * Verify built HTML files under `dist/` contain zero double-escaped HTML entities
 * and zero literal entity strings inside embedded JSON-LD or inline scripts.
 *
 * @param {string} distDir - Built output directory.
 * @param {string} [baseDir=distDir] - Base directory for relative path reporting.
 * @returns {Array<{file: string, line: number, token: string, kind: string}>} Violations found.
 */
export function scanBuiltHtml(distDir, baseDir = distDir) {
  const issues = [];
  for (const file of collectFilesByExt(distDir, [".html"])) {
    const content = fs.readFileSync(file, "utf8");
    DOUBLE_ESCAPED_RE.lastIndex = 0;
    let m;
    while ((m = DOUBLE_ESCAPED_RE.exec(content)) !== null) {
      issues.push({
        file: path.relative(baseDir, file),
        line: lineNumberAt(content, m.index),
        token: m[0],
        kind: "double-escaped-html-entity",
      });
    }
    const scriptRe = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
    let sm;
    while ((sm = scriptRe.exec(content)) !== null) {
      const body = sm[1];
      RAW_ENTITY_RE.lastIndex = 0;
      let em;
      while ((em = RAW_ENTITY_RE.exec(body)) !== null) {
        issues.push({
          file: path.relative(baseDir, file),
          line: lineNumberAt(content, sm.index + em.index),
          token: em[0],
          kind: "raw-entity-in-script",
        });
      }
    }
  }
  return issues;
}

/**
 * Verify built JS bundles (and `.ssr/` emitted JS modules) contain zero literal
 * HTML entity strings emitted from JSX/UPX text nodes.
 *
 * @param {string} distDir - Built output directory.
 * @param {string} [baseDir=distDir] - Base directory for relative path reporting.
 * @returns {Array<{file: string, line: number, token: string, kind: string}>} Violations found.
 */
export function scanBuiltJs(distDir, baseDir = distDir) {
  const issues = [];
  for (const file of collectFilesByExt(distDir, [".js", ".mjs"])) {
    const content = fs.readFileSync(file, "utf8");
    DOUBLE_ESCAPED_RE.lastIndex = 0;
    let dm;
    while ((dm = DOUBLE_ESCAPED_RE.exec(content)) !== null) {
      issues.push({
        file: path.relative(baseDir, file),
        line: lineNumberAt(content, dm.index),
        token: dm[0],
        kind: "double-escaped-js-entity",
      });
    }
    // Match entity tokens inside quoted string literals (excluding third-party React DOM escape tables if any).
    const strLitRe = /(["'`])(?:\\.|(?!\1)[^\\\r\n]){0,400}\1/g;
    let sm;
    while ((sm = strLitRe.exec(content)) !== null) {
      const lit = sm[0];
      // Skip tiny single-entity lookup values used by third-party escape helpers (e.g. "&amp;")
      // while catching any UI prose containing literal HTML entities (e.g. "Lockfile v3 &amp; integrity", "parent&gt;child").
      if (/^["']&(amp|lt|gt|quot|apos|#39|#x27);["']$/.test(lit)) continue;
      RAW_ENTITY_RE.lastIndex = 0;
      let em;
      while ((em = RAW_ENTITY_RE.exec(lit)) !== null) {
        issues.push({
          file: path.relative(baseDir, file),
          line: lineNumberAt(content, sm.index + em.index),
          token: `${em[0]} in ${lit.slice(0, 60)}`,
          kind: "literal-entity-in-js-bundle",
        });
      }
    }
  }
  return issues;
}

/**
 * Run the complete source + build HTML entity verification audit.
 *
 * @param {{rootDir?: string, checkDist?: boolean}} [opts={}] - Verification options.
 * @returns {{ok: boolean, checked: {upx: number, html: number, js: number}, issues: Array<{file: string, line: number, token: string, kind: string}>}}
 *   Structured audit report.
 */
export function verifyEntities(opts = {}) {
  const rootDir = opts.rootDir || defaultRootDir;
  const srcDir = path.join(rootDir, "src");
  const distDir = path.join(rootDir, "dist");
  const ssrDir = path.join(rootDir, ".ssr");

  const upxFiles = collectFilesByExt(srcDir, [".upx"]);
  const issues = [...scanUpxSources(srcDir, rootDir)];
  let htmlCount = 0;
  let jsCount = 0;

  if (opts.checkDist !== false && fs.existsSync(distDir)) {
    htmlCount = collectFilesByExt(distDir, [".html"]).length;
    jsCount = collectFilesByExt(distDir, [".js", ".mjs"]).length;
    issues.push(...scanBuiltHtml(distDir, rootDir));
    issues.push(...scanBuiltJs(distDir, rootDir));
  }
  if (opts.checkDist !== false && fs.existsSync(ssrDir)) {
    const ssrJs = collectFilesByExt(ssrDir, [".js", ".mjs"]);
    jsCount += ssrJs.length;
    issues.push(...scanBuiltJs(ssrDir, rootDir));
  }

  return {
    ok: issues.length === 0,
    checked: { upx: upxFiles.length, html: htmlCount, js: jsCount },
    issues,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const res = verifyEntities();
  if (!res.ok) {
    console.error(`[verify-entities] FAILED with ${res.issues.length} issue(s):`);
    for (const iss of res.issues) {
      console.error(`  - ${iss.file}:${iss.line} [${iss.kind}] ${iss.token}`);
    }
    process.exit(1);
  }
  console.log(
    `[verify-entities] OK: 0 entity leaks across ${res.checked.upx} .upx, ${res.checked.html} .html, ${res.checked.js} .js files`
  );
}
