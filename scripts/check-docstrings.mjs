/**
 * @fileoverview Strict 100% JSDoc docstring coverage verifier for `upkg`.
 * Scans all JavaScript/ESM source files across `lib/`, `bin/`, `scripts/`, and `api/`
 * to ensure every file has a `@fileoverview` header and every function, class, and class
 * method is immediately preceded by a non-empty `/** ... *\/` JSDoc block.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const SOURCE_DIRS = ["lib", "bin", "scripts", "api", "benchmarks"];
const CONTROL_KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "else", "try", "do", "return", "throw"]);

/**
 * Recursively collect all `.mjs` and `.js` source files from target directories.
 *
 * @param {string} baseDir - Repository root directory.
 * @param {string[]} dirs - Relative directories to scan.
 * @returns {string[]} Sorted list of absolute source file paths.
 */
export function collectSourceFiles(baseDir = rootDir, dirs = SOURCE_DIRS) {
  const files = [];
  for (const rel of dirs) {
    const abs = path.join(baseDir, rel);
    if (!fs.existsSync(abs)) continue;
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const full = path.join(abs, ent.name);
      if (ent.isDirectory()) {
        files.push(...collectSourceFiles(baseDir, [path.join(rel, ent.name)]));
      } else if (ent.name.endsWith(".mjs") || ent.name.endsWith(".js")) {
        files.push(full);
      }
    }
  }
  return files.sort();
}

/**
 * Determine whether line `lineIdx` is immediately preceded by a `/** ... *\/` JSDoc comment block.
 *
 * @param {string[]} lines - All lines of the source file.
 * @param {number} lineIdx - Zero-based line index of the declaration.
 * @returns {boolean} `true` if a complete JSDoc block precedes the declaration.
 */
export function hasPrecedingJsDoc(lines, lineIdx) {
  let i = lineIdx - 1;
  while (i >= 0 && lines[i].trim() === "") i--;
  if (i < 0) return false;
  if (!lines[i].trim().endsWith("*/")) return false;
  while (i >= 0) {
    const t = lines[i].trim();
    if (t.startsWith("/**")) return true;
    if (t.startsWith("/*") && !t.startsWith("/**")) return false;
    i--;
  }
  return false;
}

/**
 * Audit a single JavaScript/ESM source file for `@fileoverview` and 100% JSDoc coverage
 * on every function, class, and class method declaration.
 *
 * @param {string} filePath - Absolute path to the file being inspected.
 * @param {string} [baseDir=rootDir] - Root directory for relative display paths.
 * @returns {{file: string, total: number, documented: number, missing: Array<{line: number, symbol: string}>}}
 *   Per-file docstring coverage metrics.
 */
export function auditFileDocstrings(filePath, baseDir = rootDir) {
  const src = fs.readFileSync(filePath, "utf8");
  const lines = src.split(/\r?\n/);
  const rel = path.relative(baseDir, filePath).replace(/\\/g, "/");
  const missing = [];
  let total = 1; // File-level @fileoverview counts as 1 item
  let documented = 0;

  const headChunk = lines.slice(0, 15).join("\n");
  if (/\/\*\*[\s\S]*?@fileoverview[\s\S]*?\*\//.test(headChunk)) {
    documented++;
  } else {
    missing.push({ line: 1, symbol: "@fileoverview" });
  }

  let inBlockComment = false;
  let inClass = false;
  let classBraceDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();

    if (inBlockComment) {
      if (trimmed.includes("*/")) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith("/*")) {
      if (!trimmed.includes("*/")) inBlockComment = true;
      continue;
    }
    if (trimmed.startsWith("//") || !trimmed) continue;

    // Check function or class declarations at any indentation level.
    const fnMatch = trimmed.match(/^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/);
    const clsMatch = trimmed.match(/^(?:export\s+(?:default\s+)?)?class\s+([A-Za-z0-9_$]+)/);

    if (fnMatch) {
      total++;
      if (hasPrecedingJsDoc(lines, i)) documented++;
      else missing.push({ line: i + 1, symbol: `function ${fnMatch[1]}` });
    } else if (clsMatch) {
      total++;
      if (hasPrecedingJsDoc(lines, i)) documented++;
      else missing.push({ line: i + 1, symbol: `class ${clsMatch[1]}` });
      inClass = true;
      classBraceDepth = braceDepth + 1;
    } else if (inClass && braceDepth === classBraceDepth) {
      const methodMatch = trimmed.match(/^(?:static\s+)?(?:async\s+)?(?:get\s+|set\s+)?([A-Za-z0-9_$]+)\s*\([^)]*\)\s*\{/);
      if (methodMatch && !CONTROL_KEYWORDS.has(methodMatch[1])) {
        total++;
        if (hasPrecedingJsDoc(lines, i)) documented++;
        else missing.push({ line: i + 1, symbol: `method ${methodMatch[1]}` });
      }
    }

    // Track brace depth roughly (stripping quoted strings on the line).
    const stripped = raw
      .replace(/"(?:\\.|[^"\\])*"/g, '""')
      .replace(/'(?:\\.|[^'\\])*'/g, "''")
      .replace(/`(?:\\.|[^`\\])*`/g, "``")
      .replace(/\/\/.*$/, "");
    for (const ch of stripped) {
      if (ch === "{") braceDepth++;
      else if (ch === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
        if (inClass && braceDepth < classBraceDepth) inClass = false;
      }
    }
  }

  return { file: rel, total, documented, missing };
}

/**
 * Audit all repository JS/ESM source files and compute aggregate docstring coverage.
 *
 * @param {string} [baseDir=rootDir] - Repository root directory.
 * @param {string[]} [dirs=SOURCE_DIRS] - Directories to scan.
 * @returns {{files: Array<ReturnType<typeof auditFileDocstrings>>, total: number, documented: number, pct: number, ok: boolean}}
 *   Aggregate docstring audit report.
 */
export function auditProjectDocstrings(baseDir = rootDir, dirs = SOURCE_DIRS) {
  const paths = collectSourceFiles(baseDir, dirs);
  const files = paths.map((fp) => auditFileDocstrings(fp, baseDir));
  const total = files.reduce((s, f) => s + f.total, 0);
  const documented = files.reduce((s, f) => s + f.documented, 0);
  const pct = total === 0 ? 100 : Number(((documented / total) * 100).toFixed(2));
  return { files, total, documented, pct, ok: documented === total };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const report = auditProjectDocstrings();
  for (const f of report.files) {
    const status = f.missing.length === 0 ? "OK" : "MISSING";
    console.log(`[docs] ${status.padEnd(7)} ${f.documented}/${f.total} ${f.file}`);
    for (const m of f.missing) {
      console.error(`  -> ${f.file}:${m.line} missing JSDoc for ${m.symbol}`);
    }
  }
  console.log(`[docs] total docstring coverage: ${report.documented}/${report.total} (${report.pct}%)`);
  if (!report.ok) {
    process.exit(1);
  }
}
