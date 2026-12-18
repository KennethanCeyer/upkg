/**
 * @fileoverview Unified package source and sparse registry provider for `upkg`.
 * Coordinates sparse registry lookups, bounded concurrent downloads/verification,
 * local filesystem packages, atomic Git clones, tampered-cache quarantine,
 * CAS ingestion, and optional in-memory registries for deterministic testing.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { ContentStore, hashDirectory, hashDirectorySha512, withCacheLock } from "./integrity.mjs";
import { canonicalRemoteBase, parseManifest, readManifest } from "./manifest.mjs";
import {
  cloneGitRepoAtomic,
  findReferenceCheckoutInRoot,
  getCacheRoot,
  getRegistryUrl,
  gitCloneUrl,
  isHex40,
  listCachedTagsInRoot,
  readGitHeadCommit,
  sanitizePathToken,
} from "./provider/git.mjs";
import {
  materializeGitCheckout,
  materializeMemory,
  materializeSparseRelease,
} from "./provider/materialize.mjs";
import {
  createTarGzFromDir,
  extractTarGzToCas,
  fetchBuffer,
  fetchText,
  verifyTarballDigest,
} from "./provider/tarball.mjs";
import { sortVersionsDesc } from "./semver.mjs";

export {
  cloneGitRepoAtomic,
  createTarGzFromDir,
  extractTarGzToCas,
  fetchBuffer,
  fetchText,
  getCacheRoot,
  getRegistryUrl,
  gitCloneUrl,
  isHex40,
  readGitHeadCommit,
  sanitizePathToken,
  verifyTarballDigest,
};

/**
 * Run an async worker function across `items` with a bounded concurrency pool,
 * preserving result ordering.
 *
 * @template T, R
 * @param {T[]} items - Input items to process.
 * @param {number} concurrency - Maximum concurrent in-flight workers.
 * @param {(item: T, index: number) => Promise<R>} worker - Async item processor.
 * @returns {Promise<R[]>} Ordered array of results.
 */
export async function runConcurrent(items, concurrency, worker) {
  const list = items || [];
  if (list.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency || 8, list.length));
  const results = new Array(list.length);
  let cursor = 0;

  const runner = async () => {
    while (cursor < list.length) {
      const idx = cursor++;
      results[idx] = await worker(list[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: limit }, () => runner()));
  return results;
}

/**
 * Unified package source provider supporting sparse registries, local paths, Git repositories,
 * content-addressable store ingestion, parallel downloads, and optional in-memory packages.
 */
export class PackageProvider {
  /**
   * Construct a PackageProvider instance.
   *
   * @param {{
   *   cacheRoot?: string,
   *   registryUrl?: string,
   *   fetchImpl?: typeof fetch,
   *   memoryPackages?: Record<string, object>,
   *   useCas?: boolean,
   *   concurrency?: number
   * }} [opts={}] - Provider configuration.
   */
  constructor(opts = {}) {
    this.cacheRoot = getCacheRoot(opts.cacheRoot);
    this.registryUrl = getRegistryUrl(opts.registryUrl);
    this.fetchImpl = opts.fetchImpl || globalThis.fetch;
    this.memoryPackages = opts.memoryPackages || null;
    this.useCas = opts.useCas !== false;
    this.concurrency = opts.concurrency || 8;
    this.store = new ContentStore(this.cacheRoot);

    this.registryCache = new Map();
    this.registryByRepo = new Map();
    this.tagCache = new Map();
    this.stats = {
      remoteQueries: 0,
      httpRequests: 0,
      tarballsExtracted: 0,
      bytesDownloaded: 0,
      clones: 0,
      cacheHits: 0,
      casDedupeHits: 0,
      quarantined: 0,
    };
  }

  /**
   * Look up sparse metadata for a short package name from the memory registry or `UPKG_REGISTRY_URL`.
   *
   * @param {string} pkgName - Short registry package name (for example `"uplift"` or `"up.num"`).
   * @param {{offline?: boolean}} [opts={}] - Lookup options.
   * @returns {Promise<object | null>} Registry metadata object or `null` if not found.
   */
  async lookupRegistry(pkgName, opts = {}) {
    const key = String(pkgName || "").trim().toLowerCase();
    if (!key) return null;
    if (this.registryCache.has(key)) return this.registryCache.get(key);

    if (this.memoryPackages) {
      const memKey = Object.prototype.hasOwnProperty.call(this.memoryPackages, pkgName)
        ? pkgName
        : Object.keys(this.memoryPackages).find((k) => k.toLowerCase() === key);
      if (memKey) {
        const entry = this.memoryPackages[memKey];
        const versions = sortVersionsDesc(Object.keys(entry.versions || {}));
        const yanked = versions.filter((v) => entry.versions[v]?.yanked);
        const repo = entry.repo || `registry.upkg.dev/${memKey}`;
        const meta = {
          name: memKey,
          repo,
          versions,
          yanked,
          deprecated: entry.deprecated || "",
          license: entry.license || "",
          spec: versions[0] ? `${repo}@${versions[0]}` : repo,
          description: entry.description || "",
          advisories: entry.advisories || [],
        };
        this.registryCache.set(key, meta);
        this.registryByRepo.set(canonicalRemoteBase(repo), meta);
        return meta;
      }
    }

    const diskMetaPath = path.join(this.cacheRoot, "registry", `${sanitizePathToken(key)}.json`);
    if (opts.offline) {
      if (!fs.existsSync(diskMetaPath)) return null;
      try {
        const cached = JSON.parse(fs.readFileSync(diskMetaPath, "utf8"));
        this.registryCache.set(key, cached);
        return cached;
      } catch {
        return null;
      }
    }

    this.stats.remoteQueries++;
    this.stats.httpRequests++;
    const raw = await fetchText(`${this.registryUrl}/p/${encodeURIComponent(key)}.json`, this.fetchImpl);
    if (!raw) return null;
    this.stats.bytesDownloaded += Buffer.byteLength(raw, "utf8");
    try {
      const doc = JSON.parse(raw);
      const releases = {};
      if (doc.releases && typeof doc.releases === "object") {
        for (const [rk, rv] of Object.entries(doc.releases)) {
          if (!rv || typeof rv !== "object" || !rv.tarball) continue;
          releases[rk] = rv;
          releases[rk.startsWith("v") ? rk.slice(1) : `v${rk}`] = rv;
        }
      }
      const meta = {
        name: doc.name || key,
        repo: doc.repo || "",
        versions: sortVersionsDesc(doc.versions || Object.keys(doc.releases || {})),
        yanked: Array.isArray(doc.yanked) ? doc.yanked : [],
        deprecated: doc.deprecated || "",
        license: doc.license || "",
        spec: doc.spec || doc.repo || "",
        description: doc.description || "",
        advisories: Array.isArray(doc.advisories) ? doc.advisories : [],
        releases,
      };
      this.registryCache.set(key, meta);
      if (meta.repo) this.registryByRepo.set(canonicalRemoteBase(meta.repo), meta);
      const lockFile = path.join(this.cacheRoot, ".locks", `reg-${sanitizePathToken(key)}.lock`);
      withCacheLock(lockFile, () => {
        fs.mkdirSync(path.dirname(diskMetaPath), { recursive: true });
        fs.writeFileSync(diskMetaPath, JSON.stringify(meta), "utf8");
      });
      return meta;
    } catch {
      return null;
    }
  }

  /**
   * Concurrently prefetch sparse metadata for multiple registry package names over HTTP keep-alive.
   *
   * @param {string[]} names - Registry short package names.
   * @param {{offline?: boolean}} [opts={}] - Lookup options.
   * @returns {Promise<void>} Resolves once all metadata entries have been cached.
   */
  async prefetchRegistry(names, opts = {}) {
    const uniq = [
      ...new Set(names.map((n) => String(n || "").trim().toLowerCase()).filter((n) => n && !this.registryCache.has(n))),
    ];
    if (uniq.length === 0) return;
    await runConcurrent(uniq, this.concurrency, (n) => this.lookupRegistry(n, opts));
  }

  /**
   * Fetch and search the full sparse index catalog (`GET /index.json`).
   *
   * @param {string} [query=""] - Case-insensitive substring filter over name, description, category, and topics.
   * @returns {Promise<Array<{name: string, version: string, description: string, category: string, repo: string}>>}
   *   Matching package summaries.
   */
  async searchCatalog(query = "") {
    const q = String(query || "").trim().toLowerCase();
    let packages = [];
    if (this.memoryPackages) {
      packages = Object.keys(this.memoryPackages).map((name) => {
        const entry = this.memoryPackages[name];
        const versions = sortVersionsDesc(Object.keys(entry.versions || {}));
        return {
          name,
          version: (versions[0] || "0.1.0").replace(/^v/, ""),
          description: entry.description || "",
          category: entry.category || "Tooling",
          repo: entry.repo || `registry.upkg.dev/${name}`,
          topics: entry.topics || [],
        };
      });
    } else {
      const raw = await fetchText(`${this.registryUrl}/index.json`, this.fetchImpl);
      if (raw) {
        try {
          const doc = JSON.parse(raw);
          packages = Array.isArray(doc.packages) ? doc.packages : [];
        } catch {
          packages = [];
        }
      }
    }
    if (!q) return packages;
    return packages.filter((p) =>
      `${p.name || ""} ${p.description || ""} ${p.category || ""} ${(p.topics || []).join(" ")}`.toLowerCase().includes(q)
    );
  }

  /**
   * List locally cached SemVer tags already checked out under `$UP_PKG_DIR` for a canonical repository.
   *
   * @param {string} canonRepo - Canonical repository path.
   * @returns {string[]} Sorted SemVer tags found on disk in the cache.
   */
  listCachedTags(canonRepo) {
    return listCachedTagsInRoot(this.cacheRoot, canonRepo);
  }

  /**
   * Find an existing cached checkout directory for shared Git object reuse.
   *
   * @param {string} canonRepo - Canonical repository key.
   * @returns {string} Path to an existing cached checkout, or `""`.
   */
  findReferenceCheckout(canonRepo) {
    return findReferenceCheckoutInRoot(this.cacheRoot, canonRepo);
  }

  /**
   * List available SemVer tags for a repository.
   *
   * @param {string} repoUrl - Raw Git repository URL or base specifier.
   * @param {string} canonRepo - Canonicalized repository identifier.
   * @param {{offline?: boolean, registryName?: string}} [opts={}] - Listing options.
   * @returns {Promise<string[]>} SemVer tags sorted descending (newest first).
   */
  async listTags(repoUrl, canonRepo, opts = {}) {
    if (this.tagCache.has(canonRepo)) return this.tagCache.get(canonRepo);

    if (this.memoryPackages) {
      const memEntry = this.findMemoryPackageByRepo(canonRepo, opts.registryName);
      if (memEntry) {
        const tags = sortVersionsDesc(Object.keys(memEntry.versions || {}));
        this.tagCache.set(canonRepo, tags);
        return tags;
      }
    }
    if (this.registryByRepo.has(canonRepo)) {
      const regMeta = this.registryByRepo.get(canonRepo);
      if (regMeta?.releases && Object.keys(regMeta.releases).length > 0 && regMeta.versions.length > 0) {
        this.tagCache.set(canonRepo, regMeta.versions);
        return regMeta.versions;
      }
    }
    if (opts.registryName) {
      const regMeta = await this.lookupRegistry(opts.registryName, opts);
      if (regMeta && regMeta.versions.length > 0) {
        this.tagCache.set(canonRepo, regMeta.versions);
        return regMeta.versions;
      }
    }
    if (opts.offline) {
      const cached = this.listCachedTags(canonRepo);
      this.tagCache.set(canonRepo, cached);
      return cached;
    }

    this.stats.remoteQueries++;
    try {
      const out = execFileSync("git", ["ls-remote", "--tags", "--refs", gitCloneUrl(repoUrl)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 30000,
      });
      const tags = [];
      for (const line of out.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 2 && parts[1].startsWith("refs/tags/")) {
          tags.push(parts[1].slice("refs/tags/".length));
        }
      }
      const sorted = sortVersionsDesc(tags);
      this.tagCache.set(canonRepo, sorted);
      return sorted;
    } catch {
      const cached = this.listCachedTags(canonRepo);
      this.tagCache.set(canonRepo, cached);
      return cached;
    }
  }

  /**
   * Return the set of yanked version tags for a canonical repository or registry package.
   *
   * @param {string} canonRepo - Canonical repository key.
   * @param {string} [registryName] - Optional short registry package name.
   * @returns {Set<string>} Set of yanked version tags.
   */
  getYankedVersions(canonRepo, registryName) {
    const set = new Set();
    const mem = this.findMemoryPackageByRepo(canonRepo, registryName);
    if (mem && mem.versions) {
      for (const [ver, info] of Object.entries(mem.versions)) {
        if (info && info.yanked) set.add(ver);
      }
    }
    const meta = this.registryByRepo.get(canonRepo) || (registryName ? this.registryCache.get(registryName.toLowerCase()) : null);
    if (meta && Array.isArray(meta.yanked)) {
      for (const v of meta.yanked) set.add(v);
    }
    return set;
  }

  /**
   * Look up an in-memory package definition by canonical repository or registry name.
   *
   * @param {string} canonRepo - Canonical repository key.
   * @param {string} [registryName] - Optional short registry name.
   * @returns {object | null} Matching memory package entry or `null`.
   */
  findMemoryPackageByRepo(canonRepo, registryName) {
    if (!this.memoryPackages) return null;
    if (registryName) {
      const exact = this.memoryPackages[registryName];
      if (exact) return exact;
      const lower = registryName.toLowerCase();
      const matchedKey = Object.keys(this.memoryPackages).find((k) => k.toLowerCase() === lower);
      if (matchedKey) return this.memoryPackages[matchedKey];
    }
    for (const [name, entry] of Object.entries(this.memoryPackages)) {
      const repo = entry.repo || `registry.upkg.dev/${name}`;
      if (canonicalRemoteBase(repo) === canonRepo) return entry;
    }
    return null;
  }

  /**
   * Fetch and materialize a specific package version (local, memory, sparse tarball, or Git).
   *
   * @param {object} target - Target package descriptor.
   * @param {{offline?: boolean, update?: boolean, skipIntegrity?: boolean, expectedIntegrity?: string}} [opts={}] - Options.
   * @returns {Promise<object>} Materialized package metadata and parsed manifest.
   */
  async materializePackage(target, opts = {}) {
    if (target.kind === "local" || target.kind === "workspace") {
      const absPath = path.resolve(target.localPath);
      if (!fs.existsSync(absPath)) {
        throw new Error(`Local package directory not found: ${absPath}`);
      }
      const manifest = readManifest(absPath) || parseManifest(`[package]\nname = "${target.name}"\nversion = "0.1.0"\n`);
      const integrity = opts.skipIntegrity ? "" : hashDirectory(absPath, "sha256");
      const integritySha512 = opts.skipIntegrity ? "" : hashDirectorySha512(absPath);
      this.stats.cacheHits++;
      return { dirPath: absPath, commit: "", integrity, integritySha512, manifest, license: manifest.package.license || "" };
    }

    if (this.memoryPackages) {
      const memEntry = this.findMemoryPackageByRepo(target.canonRepo, target.registryName);
      if (memEntry) return materializeMemory(this, target, memEntry, opts);
    }

    const regMeta =
      this.registryByRepo.get(target.canonRepo) ||
      (target.registryName ? this.registryCache.get(target.registryName.toLowerCase()) : null);
    const relKey = target.ref || regMeta?.versions?.[0] || "";
    const release = regMeta?.releases && relKey ? regMeta.releases[relKey] : null;
    if (release && release.tarball) {
      return materializeSparseRelease(this, target, regMeta, relKey, release, opts);
    }

    return materializeGitCheckout(this, target, opts);
  }

  /**
   * Materialize a batch of packages concurrently using a bounded worker pool.
   *
   * @param {Array<object>} targets - Package target descriptors.
   * @param {object} [opts={}] - Materialization options.
   * @returns {Promise<Array<object>>} Ordered array of materialized package metadata.
   */
  async materializeBatch(targets, opts = {}) {
    return runConcurrent(targets, this.concurrency, (t) => this.materializePackage(t, opts));
  }
}
