/**
 * @fileoverview Git transport, cache path resolution, native `.git/HEAD` & `packed-refs` inspection,
 * and atomic race-free Git cloning for the `upkg` package provider.
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { hashBytes, withCacheLock } from "../integrity.mjs";
import { sortVersionsDesc } from "../semver.mjs";

/**
 * Resolve the active package cache directory (`$UP_PKG_DIR` or `~/.up/pkg`).
 *
 * @param {string} [overrideDir] - Optional explicit cache directory override.
 * @returns {string} Absolute cache root path.
 */
export function getCacheRoot(overrideDir) {
  if (overrideDir) return path.resolve(overrideDir);
  if (process.env.UP_PKG_DIR) return path.resolve(process.env.UP_PKG_DIR);
  return path.join(os.homedir(), ".up", "pkg");
}

/**
 * Resolve the active sparse registry base URL (`UPKG_REGISTRY_URL` or `https://upkg.uplang.dev`).
 *
 * @param {string} [overrideUrl] - Optional explicit registry URL override.
 * @returns {string} Registry base URL without trailing slash.
 */
export function getRegistryUrl(overrideUrl) {
  const raw = overrideUrl || process.env.UPKG_REGISTRY_URL || "https://upkg.uplang.dev";
  return String(raw).replace(/\/+$/, "");
}

/**
 * Convert a remote repository shorthand or URL into an executable `git clone` URL.
 *
 * @param {string} base - Repository base specifier without `@ref`.
 * @returns {string} Git-cloneable URL (`https://...`, `git@...`, `ssh://...`, or `file://...`).
 */
export function gitCloneUrl(base) {
  const s = String(base || "").trim();
  if (/^(https?:\/\/|ssh:\/\/|git@|file:\/\/)/i.test(s)) return s;
  return `https://${s}.git`;
}

/**
 * Sanitize a ref or version token for safe filesystem path usage.
 *
 * @param {string} token - Raw tag, branch, or ref string.
 * @returns {string} Filesystem-safe path token.
 */
export function sanitizePathToken(token) {
  return String(token || "HEAD").replace(/[^A-Za-z0-9._-]/g, "_");
}

/**
 * Check whether a string is a 40-character lowercase hexadecimal Git SHA-1 commit hash.
 *
 * @param {string} value - Candidate commit hash string.
 * @returns {boolean} `true` if `value` is a 40-char hex SHA-1.
 */
export function isHex40(value) {
  return /^[0-9a-f]{40}$/i.test(String(value || "").trim());
}

/**
 * Read the checked-out Git HEAD commit SHA natively from `.git/HEAD`, `.git/refs`, and `.git/packed-refs`
 * without spawning a `git rev-parse` subprocess.
 *
 * @param {string} repoDir - Directory containing `.git`.
 * @returns {string} 40-character commit SHA, or `""` if not a Git checkout.
 */
export function readGitHeadCommit(repoDir) {
  const gitDir = path.join(repoDir, ".git");
  const headPath = path.join(gitDir, "HEAD");
  if (!fs.existsSync(headPath)) return "";
  const headText = fs.readFileSync(headPath, "utf8").trim();
  if (isHex40(headText)) return headText.toLowerCase();

  if (headText.startsWith("ref:")) {
    const refName = headText.slice(4).trim();
    const looseRef = path.join(gitDir, ...refName.split("/"));
    if (fs.existsSync(looseRef)) {
      const sha = fs.readFileSync(looseRef, "utf8").trim();
      if (isHex40(sha)) return sha.toLowerCase();
    }
    const packedPath = path.join(gitDir, "packed-refs");
    if (fs.existsSync(packedPath)) {
      for (const line of fs.readFileSync(packedPath, "utf8").split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("^")) continue;
        const parts = trimmed.split(/\s+/);
        if (parts.length >= 2 && parts[1] === refName && isHex40(parts[0])) {
          return parts[0].toLowerCase();
        }
      }
    }
  }
  return "";
}

/**
 * List locally cached SemVer tags already checked out under `cacheRoot` for a canonical repository.
 *
 * @param {string} cacheRoot - Cache root directory.
 * @param {string} canonRepo - Canonical repository path (for example `"github.com/acme/common"`).
 * @returns {string[]} Sorted SemVer tags found on disk in the cache.
 */
export function listCachedTagsInRoot(cacheRoot, canonRepo) {
  const parentDir = path.join(cacheRoot, path.dirname(canonRepo));
  const baseName = path.basename(canonRepo);
  if (!fs.existsSync(parentDir)) return [];
  const prefix = `${baseName}@`;
  const tags = [];
  for (const ent of fs.readdirSync(parentDir, { withFileTypes: true })) {
    if (ent.isDirectory() && ent.name.startsWith(prefix)) {
      tags.push(ent.name.slice(prefix.length));
    }
  }
  return sortVersionsDesc(tags);
}

/**
 * Find an existing cached checkout directory for the same canonical repository to pass
 * to `git clone --reference-if-able` for shared Git object reuse.
 *
 * @param {string} cacheRoot - Cache root directory.
 * @param {string} canonRepo - Canonical repository key.
 * @returns {string} Path to an existing cached checkout, or `""` if none exists.
 */
export function findReferenceCheckoutInRoot(cacheRoot, canonRepo) {
  const parentDir = path.join(cacheRoot, path.dirname(canonRepo));
  const baseName = path.basename(canonRepo);
  if (!fs.existsSync(parentDir)) return "";
  const prefix = `${baseName}@`;
  for (const ent of fs.readdirSync(parentDir, { withFileTypes: true })) {
    if (ent.isDirectory() && (ent.name === baseName || ent.name.startsWith(prefix))) {
      const candidate = path.join(parentDir, ent.name);
      if (fs.existsSync(path.join(candidate, ".git"))) return candidate;
    }
  }
  return "";
}

/**
 * Atomically clone a Git repository into `cacheDir` using a temporary staging directory,
 * an exclusive cross-process cache lock, and atomic rename to prevent concurrent corruption.
 *
 * @param {{cacheRoot: string, repoUrl: string, canonRepo: string, ref: string, cacheDir: string}} params - Clone parameters.
 * @returns {{cloned: boolean}} Whether a fresh clone was performed (`false` if another process populated it first).
 */
export function cloneGitRepoAtomic({ cacheRoot, repoUrl, canonRepo, ref, cacheDir }) {
  const lockFile = path.join(cacheRoot, ".locks", `${hashBytes(cacheDir).slice(7)}.lock`);
  return withCacheLock(lockFile, () => {
    if (fs.existsSync(cacheDir) && fs.existsSync(path.join(cacheDir, ".git"))) {
      return { cloned: false };
    }
    fs.mkdirSync(path.dirname(cacheDir), { recursive: true });
    const tmpDir = `${cacheDir}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const refClone = findReferenceCheckoutInRoot(cacheRoot, canonRepo);
    const args = ["clone", "--quiet", "--depth", "1"];
    if (refClone) args.push("--reference-if-able", refClone, "--dissociate");
    if (ref) args.push("--branch", ref);
    args.push(gitCloneUrl(repoUrl), tmpDir);
    try {
      execFileSync("git", args, { stdio: ["ignore", "pipe", "pipe"], timeout: 60000 });
      fs.rmSync(cacheDir, { recursive: true, force: true });
      fs.renameSync(tmpDir, cacheDir);
      return { cloned: true };
    } catch (err) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      throw err;
    }
  });
}
