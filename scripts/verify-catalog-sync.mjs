/**
 * @fileoverview Strict synchronization and schema verifier between `registry.json`,
 * `src/data/catalog.upx`, `public/index.json`, and `public/p/*.json`.
 * Designed to run in CI (`npm run verify:catalog`) to prevent drift such as a package
 * registered in `registry.json` being omitted from the web catalog or sparse index.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { sanitizePkgName } from "./index.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const defaultRootDir = path.resolve(__dirname, "..");

/** Canonical categories supported across the upkg registry, API, and web UI. */
export const CANONICAL_CATEGORIES = new Set([
  "Web",
  "Runtime",
  "CLI",
  "GUI",
  "Networking",
  "Tooling",
  "Math",
  "Graphics",
  "Game",
  "Audio",
  "AI/ML",
  "Data",
  "Database",
  "Visualization",
]);

/**
 * Extract the `PACKAGES` array literal from `src/data/catalog.upx`.
 *
 * @param {string} source - Raw UTF-8 contents of `src/data/catalog.upx`.
 * @returns {Array<Record<string, unknown>>} Parsed packages array.
 */
export function parseCatalogUpxPackages(source) {
  const startMatch = source.match(/export\s+const\s+PACKAGES\s*=\s*(\[)/);
  if (!startMatch || startMatch.index === undefined) {
    throw new Error("Could not locate `export const PACKAGES = [...]` in src/data/catalog.upx");
  }
  const openIdx = startMatch.index + startMatch[0].length - 1;
  let depth = 0;
  let inStr = false;
  let escaped = false;
  let endIdx = -1;
  for (let i = openIdx; i < source.length; i++) {
    const ch = source[i];
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === "[") {
      depth++;
    } else if (ch === "]") {
      depth--;
      if (depth === 0) {
        endIdx = i;
        break;
      }
    }
  }
  if (endIdx < 0) {
    throw new Error("Unterminated PACKAGES array in src/data/catalog.upx");
  }
  return JSON.parse(source.slice(openIdx, endIdx + 1));
}

/**
 * Validate a single indexed package metadata record against the upkg schema.
 *
 * @param {Record<string, unknown>} pkg - Package object from catalog or sparse index.
 * @param {string} sourceLabel - Human-readable file label for diagnostics.
 * @returns {string[]} List of validation error messages (empty if valid).
 */
export function validatePackageSchema(pkg, sourceLabel) {
  const errors = [];
  if (!pkg || typeof pkg !== "object") {
    return [`${sourceLabel}: package entry must be an object`];
  }
  const name = String(pkg.name || "");
  if (!name || name !== sanitizePkgName(name)) {
    errors.push(`${sourceLabel}: invalid or non-canonical package name '${name}'`);
  }
  const prefix = `${sourceLabel}[${name || "?"}]`;
  if (typeof pkg.version !== "string" || !/^\d+\.\d+\.\d+/.test(pkg.version)) {
    errors.push(`${prefix}: invalid version '${pkg.version}'`);
  }
  if (typeof pkg.description !== "string" || pkg.description.trim().length < 5) {
    errors.push(`${prefix}: description must be a non-empty string`);
  }
  if (typeof pkg.repo !== "string" || !pkg.repo.startsWith("github.com/")) {
    errors.push(`${prefix}: repo must start with 'github.com/'`);
  }
  if (typeof pkg.homepage !== "string" || !/^https?:\/\//.test(pkg.homepage)) {
    errors.push(`${prefix}: homepage must be a valid http(s) URL`);
  }
  if (typeof pkg.repositoryUrl !== "string" || !pkg.repositoryUrl.startsWith("https://github.com/")) {
    errors.push(`${prefix}: repositoryUrl must start with 'https://github.com/'`);
  }
  if (typeof pkg.category !== "string" || !CANONICAL_CATEGORIES.has(pkg.category)) {
    errors.push(`${prefix}: unsupported category '${pkg.category}'`);
  }
  if (pkg.installCmd !== `up pkg add ${name}`) {
    errors.push(`${prefix}: installCmd must equal 'up pkg add ${name}'`);
  }
  if (typeof pkg.directCmd !== "string" || !pkg.directCmd.startsWith("up pkg add ")) {
    errors.push(`${prefix}: directCmd must start with 'up pkg add '`);
  }
  if (!Array.isArray(pkg.topics)) {
    errors.push(`${prefix}: topics must be an array`);
  }
  if (!Array.isArray(pkg.dependencies)) {
    errors.push(`${prefix}: dependencies must be an array`);
  }
  if (typeof pkg.example !== "string" || pkg.example.trim().length === 0) {
    errors.push(`${prefix}: example snippet must be a non-empty string`);
  }
  return errors;
}

/**
 * Verify complete synchronization between `registry.json`, `src/data/catalog.upx`,
 * `public/index.json`, and `public/p/*.json`.
 *
 * @param {{rootDir?: string}} [opts={}] - Optional root directory override.
 * @returns {{ok: boolean, registryCount: number, publicRegistryCount: number, catalogCount: number, indexCount: number, perPkgCount: number, errors: string[]}}
 *   Detailed synchronization report.
 */
export function verifyCatalogSync(opts = {}) {
  const rootDir = opts.rootDir || defaultRootDir;
  const errors = [];

  const registryPath = path.join(rootDir, "registry.json");
  const indexPath = path.join(rootDir, "public/index.json");
  const catalogPath = path.join(rootDir, "src/data/catalog.upx");
  const perPkgDir = path.join(rootDir, "public/p");

  const registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
  const indexDoc = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  const catalogPkgs = parseCatalogUpxPackages(fs.readFileSync(catalogPath, "utf8"));

  const regEntries = Array.isArray(registry.packages) ? registry.packages : [];
  const publicRegEntries = regEntries.filter((e) => !e.private);
  const indexPkgs = Array.isArray(indexDoc.packages) ? indexDoc.packages : [];
  const perPkgFiles = fs.existsSync(perPkgDir)
    ? fs.readdirSync(perPkgDir).filter((f) => f.endsWith(".json")).sort()
    : [];

  if (indexDoc.count !== indexPkgs.length) {
    errors.push(`public/index.json count (${indexDoc.count}) does not match packages.length (${indexPkgs.length})`);
  }

  const catalogByRepo = new Map();
  const catalogByName = new Map();
  for (const pkg of catalogPkgs) {
    errors.push(...validatePackageSchema(pkg, "src/data/catalog.upx"));
    const lowerName = String(pkg.name || "").toLowerCase();
    if (catalogByName.has(lowerName)) {
      errors.push(`src/data/catalog.upx: duplicate or case-colliding package '${pkg.name}'`);
    }
    catalogByName.set(lowerName, pkg);
    if (pkg.repo) {
      catalogByRepo.set(String(pkg.repo).toLowerCase(), pkg);
    }
  }

  const indexByName = new Map();
  for (const pkg of indexPkgs) {
    errors.push(...validatePackageSchema(pkg, "public/index.json"));
    indexByName.set(String(pkg.name || "").toLowerCase(), pkg);
  }

  // 1. Every public entry in registry.json must exist in catalog.upx, public/index.json, and public/p/*.json
  for (const entry of publicRegEntries) {
    const expectedRepo = `github.com/${String(entry.repo || "").trim()}`.toLowerCase();
    const matched = catalogByRepo.get(expectedRepo);
    if (!matched) {
      errors.push(
        `registry.json entry '${entry.repo}' (category '${entry.category || ""}') is missing from src/data/catalog.upx`
      );
      continue;
    }
    if (entry.category && matched.category !== entry.category) {
      errors.push(
        `category mismatch for '${matched.name}': registry.json has '${entry.category}', catalog.upx has '${matched.category}'`
      );
    }
    if (!indexByName.has(matched.name)) {
      errors.push(`registry.json package '${matched.name}' is missing from public/index.json`);
    }
    const perPkgPath = path.join(perPkgDir, `${matched.name}.json`);
    if (!fs.existsSync(perPkgPath)) {
      errors.push(`registry.json package '${matched.name}' is missing public/p/${matched.name}.json`);
    }
  }

  // 2. Exact parity across catalog.upx, public/index.json, and public/p/*.json
  for (const [name, catPkg] of catalogByName.entries()) {
    const idxPkg = indexByName.get(name);
    if (!idxPkg) {
      errors.push(`package '${name}' exists in src/data/catalog.upx but is missing from public/index.json`);
    } else if (idxPkg.version !== catPkg.version || idxPkg.homepage !== catPkg.homepage || idxPkg.category !== catPkg.category) {
      errors.push(`metadata drift between src/data/catalog.upx and public/index.json for '${name}'`);
    }
    const perPkgPath = path.join(perPkgDir, `${name}.json`);
    if (!fs.existsSync(perPkgPath)) {
      errors.push(`package '${name}' exists in src/data/catalog.upx but is missing public/p/${name}.json`);
    } else {
      const perPkg = JSON.parse(fs.readFileSync(perPkgPath, "utf8"));
      errors.push(...validatePackageSchema(perPkg, `public/p/${name}.json`));
      if (perPkg.version !== catPkg.version || perPkg.repo !== catPkg.repo) {
        errors.push(`metadata drift between src/data/catalog.upx and public/p/${name}.json for '${name}'`);
      }
    }
  }

  for (const name of indexByName.keys()) {
    if (!catalogByName.has(name)) {
      errors.push(`package '${name}' exists in public/index.json but is missing from src/data/catalog.upx`);
    }
  }

  for (const fname of perPkgFiles) {
    const stem = fname.slice(0, -".json".length).toLowerCase();
    if (!catalogByName.has(stem)) {
      errors.push(`orphan sparse JSON file public/p/${fname} has no matching package in src/data/catalog.upx`);
    }
  }

  return {
    ok: errors.length === 0,
    registryCount: regEntries.length,
    publicRegistryCount: publicRegEntries.length,
    catalogCount: catalogPkgs.length,
    indexCount: indexPkgs.length,
    perPkgCount: perPkgFiles.length,
    errors,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const report = verifyCatalogSync();
  if (!report.ok) {
    console.error(`[verify:catalog] FAILED with ${report.errors.length} error(s):`);
    for (const err of report.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  console.log(
    `[verify:catalog] OK: ${report.catalogCount} catalog packages synced with ${report.publicRegistryCount} public registry.json entries, ${report.indexCount} public/index.json entries, and ${report.perPkgCount} public/p/*.json files.`
  );
}
