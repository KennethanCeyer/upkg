/**
 * @fileoverview Deterministic SHA-256/SHA-512 content hashing, atomic cross-process cache locking,
 * tampered object quarantine, and hardlink-capable content-addressable store (CAS).
 * Provides reproducible package integrity digests (`sha256:<hex>` and `sha512:<hex>`) comparable
 * to `go.sum`, `pnpm-lock.yaml`, `uv.lock`, and Cargo checksums.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { asciiCompare } from "./semver.mjs";

const IGNORED_ENTRIES = new Set([".git", "node_modules", ".DS_Store", ".upkg-tmp"]);

/**
 * Compute a prefixed digest (`sha256:<hex>` or `sha512:<hex>`) over raw string or Buffer bytes.
 *
 * @param {string | Buffer | Uint8Array} data - Input bytes or UTF-8 string.
 * @param {"sha256" | "sha512"} [algorithm="sha256"] - Hash algorithm.
 * @returns {string} Prefixed hex digest string.
 */
export function hashBytes(data, algorithm = "sha256") {
  const algo = algorithm === "sha512" ? "sha512" : "sha256";
  const hash = crypto.createHash(algo);
  hash.update(data);
  return `${algo}:${hash.digest("hex")}`;
}

/**
 * Compute a `sha512:<hex>` digest over raw string or Buffer bytes.
 *
 * @param {string | Buffer | Uint8Array} data - Input bytes or UTF-8 string.
 * @returns {string} Prefixed SHA-512 digest string (`sha512:...`).
 */
export function hashBytesSha512(data) {
  return hashBytes(data, "sha512");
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
 * Compute a deterministic tree digest (`sha256:<hex>` or `sha512:<hex>`) for a package directory.
 * Hashes sorted POSIX relative paths, byte lengths, and exact file contents while ignoring
 * VCS metadata (`.git`) and OS ephemera (`.DS_Store`).
 *
 * @param {string} dirPath - Directory path to hash.
 * @param {"sha256" | "sha512"} [algorithm="sha256"] - Digest algorithm.
 * @returns {string} Prefixed tree digest, or `""` if directory does not exist.
 */
export function hashDirectory(dirPath, algorithm = "sha256") {
  if (!dirPath || !fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
    return "";
  }
  const algo = algorithm === "sha512" ? "sha512" : "sha256";
  const files = collectSortedFiles(dirPath);
  const hash = crypto.createHash(algo);
  hash.update("upkg-tree-v1\n");
  for (const rel of files) {
    const abs = path.join(dirPath, ...rel.split("/"));
    const buf = fs.readFileSync(abs);
    hash.update(`F ${rel} ${buf.length}\n`);
    hash.update(buf);
    hash.update("\n");
  }
  return `${algo}:${hash.digest("hex")}`;
}

/**
 * Compute a deterministic SHA-512 tree digest (`sha512:<hex>`) for a package directory.
 *
 * @param {string} dirPath - Directory path to hash.
 * @returns {string} Prefixed SHA-512 digest, or `""` if directory does not exist.
 */
export function hashDirectorySha512(dirPath) {
  return hashDirectory(dirPath, "sha512");
}

/**
 * Verify that a directory on disk matches an expected `sha256:<hex>` or `sha512:<hex>` digest.
 *
 * @param {string} dirPath - Directory path to verify.
 * @param {string} expectedIntegrity - Expected `sha256:<hex>` or `sha512:<hex>` string.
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
  const algo = expected.startsWith("sha512:") ? "sha512" : "sha256";
  const actual = hashDirectory(dirPath, algo);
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
 * Sleep synchronously for `ms` milliseconds using Atomics.wait without busy spinning.
 *
 * @param {number} ms - Milliseconds to pause.
 * @returns {void}
 */
function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, Math.max(1, ms));
}

/**
 * Acquire an exclusive cross-process lockfile using atomic `O_CREAT | O_EXCL` (`"wx"`),
 * automatically reclaiming stale locks older than `staleMs`.
 *
 * @param {string} lockPath - Absolute path to the `.lock` file.
 * @param {{timeoutMs?: number, staleMs?: number}} [opts={}] - Lock timeout and stale threshold.
 * @returns {string} Acquired lockfile path.
 */
export function acquireCacheLock(lockPath, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 15000;
  const staleMs = opts.staleMs ?? 30000;
  const deadline = Date.now() + timeoutMs;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  let delay = 5;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }), "utf8");
      } finally {
        fs.closeSync(fd);
      }
      return lockPath;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring cache lock at ${lockPath}`);
      }
      sleepSync(delay);
      delay = Math.min(50, delay * 2);
    }
  }
}

/**
 * Release a previously acquired cross-process lockfile.
 *
 * @param {string} lockPath - Lockfile path returned by `acquireCacheLock`.
 * @returns {void}
 */
export function releaseCacheLock(lockPath) {
  try {
    fs.rmSync(lockPath, { force: true });
  } catch {
    // Ignore cleanup race if already removed.
  }
}

/**
 * Execute a synchronous or asynchronous callback while holding an exclusive cross-process cache lock.
 *
 * @template T
 * @param {string} lockPath - Absolute path to the lockfile.
 * @param {() => T} fn - Critical section callback.
 * @param {{timeoutMs?: number, staleMs?: number}} [opts={}] - Lock options.
 * @returns {T} Callback return value (or Promise if `fn` is async).
 */
export function withCacheLock(lockPath, fn, opts = {}) {
  acquireCacheLock(lockPath, opts);
  try {
    const res = fn();
    if (res && typeof res.then === "function") {
      return res.finally(() => releaseCacheLock(lockPath));
    }
    releaseCacheLock(lockPath);
    return res;
  } catch (err) {
    releaseCacheLock(lockPath);
    throw err;
  }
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
 * Stores immutable package trees under `<rootDir>/store/sha256/<hex>` with cross-process locking
 * and automatic quarantine of corrupted or tampered cache entries.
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
    this.quarantineRoot = path.join(this.cacheRoot, "quarantine");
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
   * Move a corrupted or tampered directory into `<cacheRoot>/quarantine/` with diagnostic metadata.
   *
   * @param {string} srcPath - Path to the corrupted directory or file.
   * @param {string} label - Identifier or digest for the quarantined item.
   * @param {string} reason - Human-readable corruption reason.
   * @returns {string} Absolute path to the quarantined artifact, or `""` if `srcPath` did not exist.
   */
  quarantinePath(srcPath, label, reason) {
    if (!srcPath || !fs.existsSync(srcPath)) return "";
    fs.mkdirSync(this.quarantineRoot, { recursive: true });
    const safeLabel = String(label || "artifact").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
    const dst = path.join(
      this.quarantineRoot,
      `${safeLabel}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`
    );
    try {
      fs.renameSync(srcPath, dst);
    } catch {
      fs.rmSync(srcPath, { recursive: true, force: true });
      return "";
    }
    fs.writeFileSync(
      `${dst}.reason.json`,
      JSON.stringify({ label, reason, quarantinedAt: new Date().toISOString(), originalPath: srcPath }, null, 2),
      "utf8"
    );
    return dst;
  }

  /**
   * Quarantine a corrupted CAS object by its `sha256:<hex>` digest.
   *
   * @param {string} digest - Prefixed SHA-256 digest.
   * @param {string} reason - Corruption diagnosis.
   * @returns {string} Quarantine destination path.
   */
  quarantine(digest, reason = "checksum mismatch") {
    const objPath = this.objectPath(digest);
    return this.quarantinePath(objPath, digest.replace(/^sha256:/, ""), reason);
  }

  /**
   * List all artifacts currently isolated in the quarantine directory.
   *
   * @returns {Array<{name: string, path: string, reason: string}>} Quarantined artifact records.
   */
  listQuarantined() {
    if (!fs.existsSync(this.quarantineRoot)) return [];
    const entries = fs.readdirSync(this.quarantineRoot).filter((n) => !n.endsWith(".reason.json")).sort(asciiCompare);
    return entries.map((name) => {
      const full = path.join(this.quarantineRoot, name);
      let reason = "";
      try {
        reason = JSON.parse(fs.readFileSync(`${full}.reason.json`, "utf8")).reason || "";
      } catch {
        // Optional metadata file
      }
      return { name, path: full, reason };
    });
  }

  /**
   * Ingest a package directory into the content-addressable store atomically under a cache lock.
   *
   * @param {string} srcDir - Source package directory to ingest.
   * @returns {{integrity: string, integritySha512: string, storePath: string, deduplicated: boolean}} Ingestion summary.
   */
  ingestDirectory(srcDir) {
    const integrity = hashDirectory(srcDir, "sha256");
    if (!integrity) {
      throw new Error(`Cannot ingest missing directory: ${srcDir}`);
    }
    const integritySha512 = hashDirectory(srcDir, "sha512");
    const target = this.objectPath(integrity);
    if (fs.existsSync(target)) {
      return { integrity, integritySha512, storePath: target, deduplicated: true };
    }
    const lockFile = path.join(this.storeRoot, ".locks", `${integrity.slice(7)}.lock`);
    return withCacheLock(lockFile, () => {
      if (fs.existsSync(target)) {
        return { integrity, integritySha512, storePath: target, deduplicated: true };
      }
      fs.mkdirSync(this.storeRoot, { recursive: true });
      const tmpDir = `${target}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
      fs.rmSync(tmpDir, { recursive: true, force: true });
      materializeTree(srcDir, tmpDir, "copy");
      try {
        fs.renameSync(tmpDir, target);
      } catch {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
      return { integrity, integritySha512, storePath: target, deduplicated: false };
    });
  }

  /**
   * Materialize a stored package object into `targetDir` atomically via temp-dir + rename.
   *
   * @param {string} digest - Prefixed SHA-256 digest (`sha256:<hex>`).
   * @param {string} targetDir - Destination directory to populate.
   * @param {"hardlink" | "copy"} [mode="hardlink"] - File materialization mode.
   * @param {{verify?: boolean}} [opts={}] - Optional integrity check before materialization.
   * @returns {number} Number of files materialized.
   */
  materialize(digest, targetDir, mode = "hardlink", opts = {}) {
    const src = this.objectPath(digest);
    if (!fs.existsSync(src)) {
      throw new Error(`Store object not found for ${digest}`);
    }
    if (opts.verify) {
      const chk = verifyIntegrity(src, digest);
      if (!chk.ok) {
        this.quarantine(digest, chk.reason);
        const err = new Error(`Corrupted CAS object ${digest} quarantined: ${chk.reason}`);
        err.code = "EINTEGRITY";
        throw err;
      }
    }
    fs.mkdirSync(path.dirname(targetDir), { recursive: true });
    const tmpDst = `${targetDir}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const count = materializeTree(src, tmpDst, mode);
    const lockFile = path.join(this.cacheRoot, ".locks", `${hashBytes(targetDir).slice(7)}.lock`);
    withCacheLock(lockFile, () => {
      fs.rmSync(targetDir, { recursive: true, force: true });
      fs.renameSync(tmpDst, targetDir);
    });
    return count;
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
   * Verify SHA-256 integrity of every object currently stored in the CAS,
   * optionally quarantining any corrupted entries.
   *
   * @param {{quarantine?: boolean}} [opts={}] - Verification options.
   * @returns {{ok: boolean, checked: number, corrupted: Array<{integrity: string, actual: string, quarantinedPath?: string}>}}
   *   Verification report across all store objects.
   */
  verify(opts = {}) {
    const entries = this.list();
    const corrupted = [];
    for (const ent of entries) {
      const check = verifyIntegrity(ent.path, ent.integrity);
      if (!check.ok) {
        const record = { integrity: ent.integrity, actual: check.actual };
        if (opts.quarantine) {
          record.quarantinedPath = this.quarantine(ent.integrity, check.reason);
        }
        corrupted.push(record);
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
