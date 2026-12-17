/**
 * @fileoverview Deterministic SHA-256 content hashing and content-addressable store (CAS).
 * Provides reproducible package integrity digests (`sha256:<hex>`) comparable to `go.sum`,
 * `pnpm-lock.yaml`, `uv.lock`, and `packages.lock.json`, alongside a hardlink-capable store
 * under `$UP_PKG_DIR/store/sha256/` to eliminate redundant disk copies.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { asciiCompare } from "./semver.mjs";

const IGNORED_ENTRIES = new Set([".git", "node_modules", ".DS_Store", ".upkg-tmp"]);

/**
 * Compute a `sha256:<hex>` digest over raw string or Buffer bytes.
 *
 * @param {string | Buffer | Uint8Array} data - Input bytes or UTF-8 string.
 * @returns {string} Prefixed SHA-256 digest string (`sha256:...`).
 */
export function hashBytes(data) {
  const hash = crypto.createHash("sha256");
  hash.update(data);
  return `sha256:${hash.digest("hex")}`;
}

/**
 * Recursively collect sorted relative file paths beneath a root directory.
 *
 * @param {string} rootDir - Root directory to traverse.
 * @param {string} [relPrefix=""] - Relative path accumulator during recursion.
 * @param {string[]} [out=[]] - Output array populated with POSIX relative paths.
 * @returns {string[]} Deterministically sorted POSIX-style relative file paths.
 */
function collectSortedFiles(rootDir, relPrefix = "", out = []) {
  const dirPath = relPrefix ? path.join(rootDir, relPrefix) : rootDir;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  entries.sort((a, b) => asciiCompare(a.name, b.name));

  for (const ent of entries) {
    if (IGNORED_ENTRIES.has(ent.name)) continue;
    const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      collectSortedFiles(rootDir, rel, out);
    } else if (ent.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

/**
 * Compute a deterministic SHA-256 tree digest for a package directory.
 * Hashes sorted POSIX relative paths, byte lengths, and exact file contents while ignoring
 * VCS metadata (`.git`) and OS ephemera (`.DS_Store`).
 *
 * @param {string} dirPath - Directory path to hash.
 * @returns {string} Prefixed SHA-256 digest (`sha256:<hex>`), or `""` if directory does not exist.
 */
export function hashDirectory(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
    return "";
  }
  const files = collectSortedFiles(dirPath);
  const hash = crypto.createHash("sha256");
  hash.update("upkg-tree-v1\n");
  for (const rel of files) {
    const abs = path.join(dirPath, ...rel.split("/"));
    const buf = fs.readFileSync(abs);
    hash.update(`F ${rel} ${buf.length}\n`);
    hash.update(buf);
    hash.update("\n");
  }
  return `sha256:${hash.digest("hex")}`;
}

/**
 * Verify that a directory on disk matches an expected `sha256:<hex>` integrity digest.
 *
 * @param {string} dirPath - Directory path to verify.
 * @param {string} expectedIntegrity - Expected `sha256:<hex>` string.
 * @returns {{ok: boolean, expected: string, actual: string, reason: string}} Verification result.
 */
export function verifyIntegrity(dirPath, expectedIntegrity) {
  const expected = String(expectedIntegrity || "").trim();
  if (!expected) {
    return { ok: false, expected: "", actual: "", reason: "missing expected integrity digest" };
  }
  if (!dirPath || !fs.existsSync(dirPath)) {
    return { ok: false, expected, actual: "", reason: "package directory missing on disk" };
  }
  const actual = hashDirectory(dirPath);
  if (actual !== expected) {
    return { ok: false, expected, actual, reason: "content checksum mismatch" };
  }
  return { ok: true, expected, actual, reason: "" };
}

/**
 * Compute the total recursive byte size of regular files inside a directory.
 *
 * @param {string} dirPath - Directory to measure.
 * @returns {number} Total bytes of all regular files.
 */
export function directoryByteSize(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return 0;
  let total = 0;
  for (const rel of collectSortedFiles(dirPath)) {
    const abs = path.join(dirPath, ...rel.split("/"));
    total += fs.statSync(abs).size;
  }
  return total;
}

/**
 * Recursively copy or hardlink files from `srcDir` into `dstDir`.
 *
 * @param {string} srcDir - Source directory.
 * @param {string} dstDir - Destination directory.
 * @param {"hardlink" | "copy"} mode - Materialization strategy.
 * @returns {number} Number of materialized files.
 */
function materializeTree(srcDir, dstDir, mode) {
  fs.mkdirSync(dstDir, { recursive: true });
  const files = collectSortedFiles(srcDir);
  for (const rel of files) {
    const srcFile = path.join(srcDir, ...rel.split("/"));
    const dstFile = path.join(dstDir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(dstFile), { recursive: true });
    if (mode === "hardlink") {
      try {
        fs.linkSync(srcFile, dstFile);
        continue;
      } catch {
        // Fall back to copy when hardlinking across mount points or existing files.
      }
    }
    fs.copyFileSync(srcFile, dstFile);
  }
  return files.length;
}

/**
 * Content-addressable package store modeled after `pnpm` store and `uv` hardlink cache.
 * Stores immutable package trees under `<rootDir>/store/sha256/<hex>` keyed by content digest.
 */
export class ContentStore {
  /**
   * Create a new ContentStore rooted at `cacheRoot`.
   *
   * @param {string} cacheRoot - Base cache directory (typically `$UP_PKG_DIR`).
   */
  constructor(cacheRoot) {
    this.cacheRoot = path.resolve(cacheRoot);
    this.storeRoot = path.join(this.cacheRoot, "store", "sha256");
  }

  /**
   * Resolve the filesystem path for a given `sha256:<hex>` digest inside the store.
   *
   * @param {string} digest - Prefixed SHA-256 digest (`sha256:<hex>`).
   * @returns {string} Absolute directory path inside the store.
   */
  objectPath(digest) {
    const hex = String(digest || "").replace(/^sha256:/, "");
    if (!/^[0-9a-f]{64}$/.test(hex)) {
      throw new Error(`Invalid SHA-256 digest: ${digest}`);
    }
    return path.join(this.storeRoot, hex);
  }

  /**
   * Ingest a package directory into the content-addressable store if not already present.
   *
   * @param {string} srcDir - Source package directory to ingest.
   * @returns {{integrity: string, storePath: string, deduplicated: boolean}} Ingestion summary.
   */
  ingestDirectory(srcDir) {
    const integrity = hashDirectory(srcDir);
    if (!integrity) {
      throw new Error(`Cannot ingest missing directory: ${srcDir}`);
    }
    const target = this.objectPath(integrity);
    if (fs.existsSync(target)) {
      return { integrity, storePath: target, deduplicated: true };
    }
    fs.mkdirSync(this.storeRoot, { recursive: true });
    const tmpDir = `${target}.tmp-${process.pid}-${Date.now()}`;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    materializeTree(srcDir, tmpDir, "copy");
    try {
      fs.renameSync(tmpDir, target);
    } catch {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    return { integrity, storePath: target, deduplicated: false };
  }

  /**
   * Materialize a stored package object into `targetDir` using hardlinks (with copy fallback).
   *
   * @param {string} digest - Prefixed SHA-256 digest (`sha256:<hex>`).
   * @param {string} targetDir - Destination directory to populate.
   * @param {"hardlink" | "copy"} [mode="hardlink"] - File materialization mode.
   * @returns {number} Number of files materialized.
   */
  materialize(digest, targetDir, mode = "hardlink") {
    const src = this.objectPath(digest);
    if (!fs.existsSync(src)) {
      throw new Error(`Store object not found for ${digest}`);
    }
    fs.rmSync(targetDir, { recursive: true, force: true });
    return materializeTree(src, targetDir, mode);
  }

  /**
   * List all content-addressed package objects currently stored in the CAS.
   *
   * @returns {Array<{integrity: string, path: string, bytes: number}>} Sorted list of store entries.
   */
  list() {
    if (!fs.existsSync(this.storeRoot)) return [];
    const dirs = fs.readdirSync(this.storeRoot).filter((d) => /^[0-9a-f]{64}$/.test(d)).sort(asciiCompare);
    return dirs.map((hex) => {
      const full = path.join(this.storeRoot, hex);
      return {
        integrity: `sha256:${hex}`,
        path: full,
        bytes: directoryByteSize(full),
      };
    });
  }

  /**
   * Verify SHA-256 integrity of every object currently stored in the CAS.
   *
   * @returns {{ok: boolean, checked: number, corrupted: Array<{integrity: string, actual: string}>}}
   *   Verification report across all store objects.
   */
  verify() {
    const entries = this.list();
    const corrupted = [];
    for (const ent of entries) {
      const check = verifyIntegrity(ent.path, ent.integrity);
      if (!check.ok) {
        corrupted.push({ integrity: ent.integrity, actual: check.actual });
      }
    }
    return { ok: corrupted.length === 0, checked: entries.length, corrupted };
  }

  /**
   * Remove store objects whose digests are not present in `referencedDigests`.
   *
   * @param {Set<string> | string[]} referencedDigests - Active digests to retain.
   * @returns {{removed: number, kept: number, freedBytes: number}} Prune summary.
   */
  prune(referencedDigests) {
    const keep = new Set(referencedDigests || []);
    const entries = this.list();
    let removed = 0;
    let kept = 0;
    let freedBytes = 0;
    for (const ent of entries) {
      if (keep.has(ent.integrity)) {
        kept++;
      } else {
        freedBytes += ent.bytes;
        fs.rmSync(ent.path, { recursive: true, force: true });
        removed++;
      }
    }
    return { removed, kept, freedBytes };
  }

  /**
   * Delete all objects from the content-addressable store.
   *
   * @returns {{removed: number, freedBytes: number}} Cleanup summary.
   */
  clean() {
    const res = this.prune([]);
    return { removed: res.removed, freedBytes: res.freedBytes };
  }
}
