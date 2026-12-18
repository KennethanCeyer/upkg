/**
 * @fileoverview Package publishing pre-flight validator and tarball packager (`upkg publish --dry-run`).
 * Checks manifest completeness (`name`, SemVer `version`, `description`, `license`, `entry`),
 * verifies `README.md` and `LICENSE` presence, honors `.upkgignore` / default exclusions,
 * enforces package size budgets, builds a deterministic `.tar.gz`, and computes SHA-256 & SHA-512 digests.
 */

import fs from "node:fs";
import path from "node:path";

import { hashBytes, hashBytesSha512 } from "../integrity.mjs";
import { readManifest } from "../manifest.mjs";
import { createTarGzFromDir } from "../provider.mjs";
import { ResolutionError } from "../resolver.mjs";
import { asciiCompare, parseSemVer } from "../semver.mjs";

const DEFAULT_EXCLUDED_DIRS = new Set([".git", "node_modules", "dist", "target", ".cache", ".ssr", ".upkg", ".upkg-tmp"]);
const DEFAULT_EXCLUDED_FILES = new Set([".DS_Store", "up.lock"]);
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB

/**
 * Load simple line-based ignore patterns from `.upkgignore` inside `dir` (if present).
 *
 * @param {string} dir - Package root directory.
 * @returns {string[]} Non-empty, non-comment ignore patterns.
 */
function readIgnorePatterns(dir) {
  const fp = path.join(dir, ".upkgignore");
  if (!fs.existsSync(fp)) return [];
  return fs
    .readFileSync(fp, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}

/**
 * Check whether a relative POSIX path matches any simple ignore pattern (`dir/`, `*.ext`, or literal path).
 *
 * @param {string} relPath - POSIX relative path.
 * @param {string[]} patterns - Ignore pattern list.
 * @returns {boolean} `true` if `relPath` should be excluded.
 */
function matchesIgnorePattern(relPath, patterns) {
  for (const pat of patterns) {
    if (pat.endsWith("/")) {
      const dirPrefix = pat.slice(0, -1);
      if (relPath === dirPrefix || relPath.startsWith(`${dirPrefix}/`)) return true;
    } else if (pat.startsWith("*.")) {
      if (relPath.endsWith(pat.slice(1))) return true;
    } else if (relPath === pat || relPath.endsWith(`/${pat}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Collect sorted publishable files inside a package directory along with individual byte sizes.
 *
 * @param {string} dir - Package root directory.
 * @returns {{files: Array<{path: string, bytes: number}>, totalBytes: number}} Collected file manifest.
 */
export function collectPublishFiles(dir) {
  const absDir = path.resolve(dir);
  const patterns = readIgnorePatterns(absDir);
  const files = [];
  let totalBytes = 0;

  const walk = (rel) => {
    const cur = rel ? path.join(absDir, ...rel.split("/")) : absDir;
    const ents = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => asciiCompare(a.name, b.name));
    for (const ent of ents) {
      const next = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (DEFAULT_EXCLUDED_DIRS.has(ent.name) || matchesIgnorePattern(next, patterns)) continue;
        walk(next);
      } else if (ent.isFile()) {
        if (DEFAULT_EXCLUDED_FILES.has(ent.name) || matchesIgnorePattern(next, patterns)) continue;
        const bytes = fs.statSync(path.join(absDir, ...next.split("/"))).size;
        files.push({ path: next, bytes });
        totalBytes += bytes;
      }
    }
  };
  walk("");
  return { files, totalBytes };
}

/**
 * Run a comprehensive pre-flight validation and deterministic dry-run archive build for publishing
 * a package (`upkg publish --dry-run`).
 *
 * @param {string} dir - Package root directory.
 * @param {{dryRun?: boolean, strict?: boolean, maxBytes?: number}} [opts={}] - Publish validation options.
 * @returns {{
 *   ok: boolean,
 *   dryRun: boolean,
 *   package: {name: string, version: string, description: string, license: string, entry: string},
 *   files: Array<{path: string, bytes: number}>,
 *   fileCount: number,
 *   totalBytes: number,
 *   tarballBytes: number,
 *   sha256: string,
 *   sha512: string,
 *   warnings: Array<{code: string, message: string}>,
 *   errors: Array<{code: string, message: string}>
 * }} Structured publish pre-flight report.
 */
export function publishProject(dir, opts = {}) {
  const absDir = path.resolve(dir);
  const manifest = readManifest(absDir);
  if (!manifest) {
    throw new ResolutionError(`upkg.toml not found in ${absDir}`, { code: "ENOMANIFEST" });
  }

  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const errors = [];
  const warnings = [];
  const pkg = manifest.package;

  if (!pkg.name || !/^[a-z0-9][a-z0-9._-]*$/i.test(pkg.name)) {
    errors.push({ code: "INVALID_NAME", message: `Invalid or missing [package].name ('${pkg.name || ""}')` });
  }
  if (!pkg.version || !parseSemVer(pkg.version)) {
    errors.push({ code: "INVALID_VERSION", message: `Invalid SemVer [package].version ('${pkg.version || ""}')` });
  }
  if (!pkg.description || pkg.description.trim().length < 4) {
    warnings.push({ code: "MISSING_DESCRIPTION", message: "Missing [package].description in upkg.toml" });
  }
  if (!pkg.license) {
    warnings.push({ code: "MISSING_LICENSE_FIELD", message: "Missing [package].license field in upkg.toml" });
  }
  if (pkg.entry && !fs.existsSync(path.join(absDir, pkg.entry))) {
    errors.push({ code: "MISSING_ENTRY", message: `Configured entry file '${pkg.entry}' does not exist` });
  }

  const { files, totalBytes } = collectPublishFiles(absDir);
  const lowerNames = new Set(files.map((f) => f.path.toLowerCase()));
  if (![...lowerNames].some((n) => n === "readme.md" || n === "readme" || n === "readme.txt")) {
    warnings.push({ code: "MISSING_README", message: "No README.md found in package root" });
  }
  if (![...lowerNames].some((n) => n === "license" || n === "license.md" || n === "license.txt")) {
    warnings.push({ code: "MISSING_LICENSE_FILE", message: "No LICENSE file found in package root" });
  }
  if (totalBytes > maxBytes) {
    errors.push({
      code: "PACKAGE_TOO_LARGE",
      message: `Uncompressed package size (${totalBytes} bytes) exceeds limit (${maxBytes} bytes)`,
    });
  }

  const relPaths = files.map((f) => f.path);
  const tarBuf = relPaths.length > 0 ? createTarGzFromDir(absDir, `${pkg.name || "package"}-${pkg.version || "0.0.0"}/`, relPaths) : Buffer.alloc(0);
  const sha256 = hashBytes(tarBuf);
  const sha512 = hashBytesSha512(tarBuf);

  const ok = opts.strict ? errors.length === 0 && warnings.length === 0 : errors.length === 0;
  return {
    ok,
    dryRun: opts.dryRun !== false,
    package: {
      name: pkg.name,
      version: pkg.version,
      description: pkg.description,
      license: pkg.license,
      entry: pkg.entry,
    },
    files,
    fileCount: files.length,
    totalBytes,
    tarballBytes: tarBuf.length,
    sha256,
    sha512,
    warnings,
    errors,
  };
}
