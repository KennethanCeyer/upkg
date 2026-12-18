/**
 * @fileoverview Package materialization strategies for `PackageProvider`:
 * local/workspace directories, in-memory registry fixtures, sparse HTTP `.tar.gz` releases
 * with tampered-cache quarantine, and race-free atomic Git checkouts.
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { hashDirectory, hashDirectorySha512, verifyIntegrity, withCacheLock } from "../integrity.mjs";
import { parseManifest, readManifest } from "../manifest.mjs";
import { sortVersionsDesc } from "../semver.mjs";
import { cloneGitRepoAtomic, readGitHeadCommit, sanitizePathToken } from "./git.mjs";
import { extractTarGzToCas, fetchBuffer } from "./tarball.mjs";

/**
 * Materialize an in-memory package fixture into the cache directory atomically.
 *
 * @param {import("../provider.mjs").PackageProvider} provider - Owning PackageProvider instance.
 * @param {object} target - Target package descriptor.
 * @param {object} memEntry - Memory package entry.
 * @param {object} opts - Materialization options.
 * @returns {object} Materialized package metadata.
 */
export function materializeMemory(provider, target, memEntry, opts) {
  const verKey = target.ref || sortVersionsDesc(Object.keys(memEntry.versions || {}))[0];
  const verData = memEntry.versions && memEntry.versions[verKey];
  if (!verData) {
    throw new Error(`Version '${verKey}' not found in package '${target.name}'`);
  }
  const dirPath = path.join(provider.cacheRoot, `${target.canonRepo}@${sanitizePathToken(verKey)}`);
  const lockFile = path.join(provider.cacheRoot, ".locks", `${crypto.createHash("sha256").update(dirPath).digest("hex")}.lock`);

  if (!fs.existsSync(dirPath)) {
    withCacheLock(lockFile, () => {
      if (fs.existsSync(dirPath)) {
        provider.stats.cacheHits++;
        return;
      }
      const tmpDir = `${dirPath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
      fs.mkdirSync(tmpDir, { recursive: true });
      const tomlStr =
        typeof verData.manifest === "string"
          ? verData.manifest
          : `[package]\nname = "${target.name}"\nversion = "${verKey.replace(/^v/, "")}"\n`;
      fs.writeFileSync(path.join(tmpDir, "upkg.toml"), tomlStr, "utf8");
      for (const [relFile, content] of Object.entries(verData.files || {})) {
        const full = path.join(tmpDir, relFile);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, "utf8");
      }
      fs.mkdirSync(path.dirname(dirPath), { recursive: true });
      fs.renameSync(tmpDir, dirPath);
      provider.stats.clones++;
    });
  } else {
    provider.stats.cacheHits++;
  }

  let integrity = verData.integrity || "";
  let integritySha512 = verData.integritySha512 || "";
  if (!integrity && !opts.skipIntegrity) {
    if (provider.useCas) {
      const cas = provider.store.ingestDirectory(dirPath);
      integrity = cas.integrity;
      integritySha512 = cas.integritySha512;
      if (cas.deduplicated) provider.stats.casDedupeHits++;
    } else {
      integrity = hashDirectory(dirPath, "sha256");
      integritySha512 = hashDirectorySha512(dirPath);
    }
  }
  const manifest =
    typeof verData.manifest === "string"
      ? parseManifest(verData.manifest)
      : readManifest(dirPath) || parseManifest(`[package]\nname = "${target.name}"\nversion = "${verKey.replace(/^v/, "")}"\n`);
  return {
    dirPath,
    commit: verData.commit || "",
    integrity,
    integritySha512,
    manifest,
    yanked: Boolean(verData.yanked),
    deprecated: verData.deprecated || memEntry.deprecated || "",
    license: manifest.package.license || verData.license || memEntry.license || "",
    advisory: verData.advisory || "",
  };
}

/**
 * Materialize a package release from a sparse HTTP/file `.tar.gz` registry release,
 * automatically quarantining any tampered local checkout before re-fetching.
 *
 * @param {import("../provider.mjs").PackageProvider} provider - Owning PackageProvider instance.
 * @param {object} target - Target package descriptor.
 * @param {object} regMeta - Sparse registry metadata record.
 * @param {string} relKey - Selected release tag key.
 * @param {object} release - Release descriptor containing `tarball` and optional `sha256`.
 * @param {object} opts - Materialization options.
 * @returns {Promise<object>} Materialized package metadata.
 */
export async function materializeSparseRelease(provider, target, regMeta, relKey, release, opts) {
  const cacheDir = path.join(provider.cacheRoot, `${target.canonRepo}@${sanitizePathToken(relKey)}`);
  const commit =
    String(release.sha256 || "").replace(/^sha256:/, "") ||
    crypto.createHash("sha256").update(`${target.canonRepo}@${relKey}`).digest("hex");

  let cacheValid = fs.existsSync(path.join(cacheDir, "upkg.toml"));
  if (cacheValid && opts.expectedIntegrity) {
    const chk = verifyIntegrity(cacheDir, opts.expectedIntegrity);
    if (!chk.ok) {
      provider.store.quarantinePath(cacheDir, `${target.name}-${relKey}`, chk.reason);
      provider.stats.quarantined++;
      cacheValid = false;
    }
  }

  let integrity = "";
  let integritySha512 = "";
  if (cacheValid) {
    provider.stats.cacheHits++;
    integrity = opts.skipIntegrity ? "" : hashDirectory(cacheDir, "sha256");
    integritySha512 = opts.skipIntegrity ? "" : hashDirectorySha512(cacheDir);
  } else {
    if (opts.offline && !release.tarball.startsWith("file://")) {
      throw new Error(`Package '${target.name}@${relKey}' is not cached for --offline mode`);
    }
    provider.stats.httpRequests++;
    const gzBuf = await fetchBuffer(release.tarball, provider.fetchImpl);
    if (!gzBuf) {
      throw new Error(`Failed to download tarball for '${target.name}@${relKey}' from ${release.tarball}`);
    }
    provider.stats.bytesDownloaded += gzBuf.length;
    const ex = extractTarGzToCas(gzBuf, release.sha256 || "", provider.store, cacheDir);
    provider.stats.tarballsExtracted++;
    if (ex.deduplicated) provider.stats.casDedupeHits++;
    integrity = ex.integrity;
    integritySha512 = ex.integritySha512;
  }

  const manifest =
    readManifest(cacheDir) ||
    parseManifest(`[package]\nname = "${target.name}"\nversion = "${(release.version || relKey).replace(/^v/, "")}"\n`);
  return {
    dirPath: cacheDir,
    commit,
    integrity,
    integritySha512,
    manifest,
    license: manifest.package.license || regMeta?.license || "",
  };
}

/**
 * Materialize a package via atomic Git clone / fast-forward pull under `$UP_PKG_DIR`.
 *
 * @param {import("../provider.mjs").PackageProvider} provider - Owning PackageProvider instance.
 * @param {object} target - Target package descriptor.
 * @param {object} opts - Materialization options.
 * @returns {object} Materialized package metadata.
 */
export function materializeGitCheckout(provider, target, opts) {
  const cacheDir = target.ref
    ? path.join(provider.cacheRoot, `${target.canonRepo}@${sanitizePathToken(target.ref)}`)
    : path.join(provider.cacheRoot, target.canonRepo);

  if (fs.existsSync(cacheDir) && fs.existsSync(path.join(cacheDir, ".git"))) {
    if (opts.update && !target.ref && !opts.offline) {
      try {
        execFileSync("git", ["-C", cacheDir, "pull", "--ff-only", "--quiet"], {
          stdio: ["ignore", "ignore", "ignore"],
          timeout: 30000,
        });
      } catch {
        // Retain existing checkout if fast-forward fails.
      }
    }
    provider.stats.cacheHits++;
  } else {
    if (opts.offline) {
      throw new Error(`Package '${target.name}@${target.ref || "HEAD"}' is not cached for --offline mode`);
    }
    const res = cloneGitRepoAtomic({
      cacheRoot: provider.cacheRoot,
      repoUrl: target.repoUrl,
      canonRepo: target.canonRepo,
      ref: target.ref,
      cacheDir,
    });
    if (res.cloned) provider.stats.clones++;
    else provider.stats.cacheHits++;
  }

  const commit = readGitHeadCommit(cacheDir);
  let integrity = "";
  let integritySha512 = "";
  if (!opts.skipIntegrity) {
    if (provider.useCas) {
      const cas = provider.store.ingestDirectory(cacheDir);
      integrity = cas.integrity;
      integritySha512 = cas.integritySha512;
      if (cas.deduplicated) provider.stats.casDedupeHits++;
    } else {
      integrity = hashDirectory(cacheDir, "sha256");
      integritySha512 = hashDirectorySha512(cacheDir);
    }
  }
  const manifest = readManifest(cacheDir) || parseManifest(`[package]\nname = "${target.name}"\nversion = "0.1.0"\n`);
  return {
    dirPath: cacheDir,
    commit,
    integrity,
    integritySha512,
    manifest,
    license: manifest.package.license || "",
  };
}
