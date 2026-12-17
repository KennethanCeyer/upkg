/**
 * @fileoverview Package source and sparse registry provider for `upkg`.
 * Handles registry short names (`UPKG_REGISTRY_URL`), local filesystem packages,
 * Git repositories (including native `.git/HEAD` and `packed-refs` inspection,
 * shared object clones, and offline tag cache), content-addressable store ingestion,
 * and optional in-memory registries for deterministic isolated testing.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ContentStore, hashDirectory } from "./integrity.mjs";
import { canonicalRemoteBase, parseManifest, readManifest } from "./manifest.mjs";
import { sortVersionsDesc } from "./semver.mjs";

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
 * Fetch UTF-8 text from an `http://`, `https://`, or `file://` URL.
 *
 * @param {string} url - Target URL.
 * @param {typeof fetch} [fetchImpl=globalThis.fetch] - Fetch implementation.
 * @returns {Promise<string | null>} Response text, or `null` if unavailable.
 */
export async function fetchText(url, fetchImpl = globalThis.fetch) {
  if (url.startsWith("file://")) {
    const fsPath = url.replace(/^file:\/\//, "");
    if (!fs.existsSync(fsPath)) return null;
    return fs.readFileSync(fsPath, "utf8");
  }
  try {
    const resp = await fetchImpl(url, {
      headers: { "User-Agent": "upkg/0.3.0 (+https://upkg.uplang.dev)" },
    });
    if (!resp.ok) return null;
    return await resp.text();
  } catch {
    return null;
  }
}

/**
 * Unified package source provider supporting sparse registries, local paths, Git repositories,
 * content-addressable store ingestion, and optional in-memory package definitions.
 */
export class PackageProvider {
  /**
   * Construct a PackageProvider instance.
   *
   * @param {{
   *   cacheRoot?: string,
   *   registryUrl?: string,
   *   fetchImpl?: typeof fetch,
   *   memoryPackages?: Record<string, {
   *     repo?: string,
   *     versions: Record<string, {
   *       manifest: string | object,
   *       commit?: string,
   *       integrity?: string,
   *       files?: Record<string, string>,
   *       yanked?: boolean,
   *       advisory?: string
   *     }>
   *   }>,
   *   useCas?: boolean
   * }} [opts={}] - Provider configuration.
   */
  constructor(opts = {}) {
    this.cacheRoot = getCacheRoot(opts.cacheRoot);
    this.registryUrl = getRegistryUrl(opts.registryUrl);
    this.fetchImpl = opts.fetchImpl || globalThis.fetch;
    this.memoryPackages = opts.memoryPackages || null;
    this.useCas = opts.useCas !== false;
    this.store = new ContentStore(this.cacheRoot);

    this.registryCache = new Map();
    this.tagCache = new Map();
    this.stats = {
      remoteQueries: 0,
      clones: 0,
      cacheHits: 0,
      casDedupeHits: 0,
    };
  }

  /**
   * Look up sparse metadata for a short package name from the memory registry or `UPKG_REGISTRY_URL`.
   *
   * @param {string} pkgName - Short registry package name (for example `"uplift"` or `"up.num"`).
   * @param {{offline?: boolean}} [opts={}] - Lookup options.
   * @returns {Promise<{name: string, repo: string, versions: string[], spec: string, description?: string, advisories?: Array<{id: string, affected: string, severity: string, summary: string}>} | null>}
   *   Registry metadata object or `null` if not found.
   */
  async lookupRegistry(pkgName, opts = {}) {
    const key = String(pkgName || "").trim().toLowerCase();
    if (!key) return null;
    if (this.registryCache.has(key)) return this.registryCache.get(key);

    if (this.memoryPackages) {
      const memKey =
        Object.prototype.hasOwnProperty.call(this.memoryPackages, pkgName)
          ? pkgName
          : Object.keys(this.memoryPackages).find((k) => k.toLowerCase() === key);
      if (memKey) {
        const entry = this.memoryPackages[memKey];
        const versions = sortVersionsDesc(Object.keys(entry.versions || {}));
        const repo = entry.repo || `registry.upkg.dev/${memKey}`;
        const meta = {
          name: memKey,
          repo,
          versions,
          spec: versions[0] ? `${repo}@${versions[0]}` : repo,
          description: entry.description || "",
          advisories: entry.advisories || [],
        };
        this.registryCache.set(key, meta);
        return meta;
      }
    }

    const diskMetaPath = path.join(this.cacheRoot, "registry", `${sanitizePathToken(key)}.json`);
    if (opts.offline) {
      if (fs.existsSync(diskMetaPath)) {
        try {
          const cached = JSON.parse(fs.readFileSync(diskMetaPath, "utf8"));
          this.registryCache.set(key, cached);
          return cached;
        } catch {
          return null;
        }
      }
      return null;
    }

    this.stats.remoteQueries++;
    const raw = await fetchText(`${this.registryUrl}/p/${encodeURIComponent(key)}.json`, this.fetchImpl);
    if (!raw) return null;
    try {
      const doc = JSON.parse(raw);
      const meta = {
        name: doc.name || key,
        repo: doc.repo || "",
        versions: sortVersionsDesc(doc.versions || []),
        spec: doc.spec || doc.repo || "",
        description: doc.description || "",
        advisories: Array.isArray(doc.advisories) ? doc.advisories : [],
      };
      this.registryCache.set(key, meta);
      fs.mkdirSync(path.dirname(diskMetaPath), { recursive: true });
      fs.writeFileSync(diskMetaPath, JSON.stringify(meta), "utf8");
      return meta;
    } catch {
      return null;
    }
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
    return packages.filter((p) => {
      const hay = `${p.name || ""} ${p.description || ""} ${p.category || ""} ${(p.topics || []).join(" ")}`.toLowerCase();
      return hay.includes(q);
    });
  }

  /**
   * List locally cached SemVer tags already checked out under `$UP_PKG_DIR` for a canonical repository.
   *
   * @param {string} canonRepo - Canonical repository path (for example `"github.com/acme/common"`).
   * @returns {string[]} Sorted SemVer tags found on disk in the cache.
   */
  listCachedTags(canonRepo) {
    const parentDir = path.join(this.cacheRoot, path.dirname(canonRepo));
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
   * @param {string} canonRepo - Canonical repository key.
   * @returns {string} Path to an existing cached checkout, or `""` if none exists.
   */
  findReferenceCheckout(canonRepo) {
    const parentDir = path.join(this.cacheRoot, path.dirname(canonRepo));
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
   * List available SemVer tags for a repository (using memory registry, sparse registry metadata,
   * local cache when offline, or `git ls-remote --tags`).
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
   * Fetch and materialize a specific package version (from local path, memory registry, or Git cache)
   * and return its manifest, resolved directory path, commit SHA, and SHA-256 content integrity.
   *
   * @param {{
   *   kind: "local" | "workspace" | "git" | "registry",
   *   name: string,
   *   repoUrl: string,
   *   canonRepo: string,
   *   ref: string,
   *   localPath?: string,
   *   registryName?: string
   * }} target - Target package descriptor to materialize.
   * @param {{offline?: boolean, update?: boolean, skipIntegrity?: boolean}} [opts={}] - Materialization options.
   * @returns {Promise<{
   *   dirPath: string,
   *   commit: string,
   *   integrity: string,
   *   manifest: ReturnType<typeof parseManifest>,
   *   yanked?: boolean,
   *   advisory?: string
   * }>} Materialized package metadata and parsed manifest.
   */
  async materializePackage(target, opts = {}) {
    if (target.kind === "local" || target.kind === "workspace") {
      const absPath = path.resolve(target.localPath);
      if (!fs.existsSync(absPath)) {
        throw new Error(`Local package directory not found: ${absPath}`);
      }
      const manifest = readManifest(absPath) || parseManifest(`[package]\nname = "${target.name}"\nversion = "0.1.0"\n`);
      const integrity = opts.skipIntegrity ? "" : hashDirectory(absPath);
      this.stats.cacheHits++;
      return { dirPath: absPath, commit: "", integrity, manifest };
    }

    if (this.memoryPackages) {
      const memEntry = this.findMemoryPackageByRepo(target.canonRepo, target.registryName);
      if (memEntry) {
        const verKey = target.ref || sortVersionsDesc(Object.keys(memEntry.versions || {}))[0];
        const verData = memEntry.versions && memEntry.versions[verKey];
        if (!verData) {
          throw new Error(`Version '${verKey}' not found in package '${target.name}'`);
        }
        const dirPath = path.join(this.cacheRoot, `${target.canonRepo}@${sanitizePathToken(verKey)}`);
        if (!fs.existsSync(dirPath)) {
          fs.mkdirSync(dirPath, { recursive: true });
          const tomlStr =
            typeof verData.manifest === "string"
              ? verData.manifest
              : `[package]\nname = "${target.name}"\nversion = "${verKey.replace(/^v/, "")}"\n`;
          fs.writeFileSync(path.join(dirPath, "upkg.toml"), tomlStr, "utf8");
          for (const [relFile, content] of Object.entries(verData.files || {})) {
            const full = path.join(dirPath, relFile);
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, content, "utf8");
          }
          this.stats.clones++;
        } else {
          this.stats.cacheHits++;
        }
        let integrity = verData.integrity || "";
        if (!integrity && !opts.skipIntegrity) {
          if (this.useCas) {
            const cas = this.store.ingestDirectory(dirPath);
            integrity = cas.integrity;
            if (cas.deduplicated) this.stats.casDedupeHits++;
          } else {
            integrity = hashDirectory(dirPath);
          }
        }
        const manifest =
          typeof verData.manifest === "string"
            ? parseManifest(verData.manifest)
            : readManifest(dirPath) || parseManifest(`[package]\nname = "${target.name}"\n`);
        return {
          dirPath,
          commit: verData.commit || "",
          integrity,
          manifest,
          yanked: Boolean(verData.yanked),
          advisory: verData.advisory || "",
        };
      }
    }

    // Real Git checkout path under $UP_PKG_DIR/<canonRepo>[@<ref>]
    const cacheDir = target.ref
      ? path.join(this.cacheRoot, `${target.canonRepo}@${sanitizePathToken(target.ref)}`)
      : path.join(this.cacheRoot, target.canonRepo);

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
      this.stats.cacheHits++;
    } else {
      if (opts.offline) {
        throw new Error(`Package '${target.name}@${target.ref || "HEAD"}' is not cached for --offline mode`);
      }
      fs.mkdirSync(path.dirname(cacheDir), { recursive: true });
      const refClone = this.findReferenceCheckout(target.canonRepo);
      const args = ["clone", "--quiet", "--depth", "1"];
      if (refClone) {
        args.push("--reference-if-able", refClone, "--dissociate");
      }
      if (target.ref) {
        args.push("--branch", target.ref);
      }
      args.push(gitCloneUrl(target.repoUrl), cacheDir);
      execFileSync("git", args, { stdio: ["ignore", "pipe", "pipe"], timeout: 60000 });
      this.stats.clones++;
    }

    const commit = readGitHeadCommit(cacheDir);
    let integrity = "";
    if (!opts.skipIntegrity) {
      if (this.useCas) {
        const cas = this.store.ingestDirectory(cacheDir);
        integrity = cas.integrity;
        if (cas.deduplicated) this.stats.casDedupeHits++;
      } else {
        integrity = hashDirectory(cacheDir);
      }
    }
    const manifest = readManifest(cacheDir) || parseManifest(`[package]\nname = "${target.name}"\nversion = "0.1.0"\n`);
    return { dirPath: cacheDir, commit, integrity, manifest };
  }
}
