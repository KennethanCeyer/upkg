/**
 * @fileoverview Package source and sparse registry provider for `upkg`.
 * Handles registry short names (`UPKG_REGISTRY_URL`), local filesystem packages,
 * Git repositories (including native `.git/HEAD` and `packed-refs` inspection,
 * shared object clones, and offline tag cache), content-addressable store ingestion,
 * and optional in-memory registries for deterministic isolated testing.
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { ContentStore, hashDirectory } from "./integrity.mjs";
import { canonicalRemoteBase, parseManifest, readManifest } from "./manifest.mjs";
import { asciiCompare, sortVersionsDesc } from "./semver.mjs";

const keepAliveHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });

/**
 * Fetch raw binary bytes from an `http://`, `https://`, or `file://` URL using a persistent
 * HTTP/1.1 keep-alive agent for `http://` URLs.
 *
 * @param {string} url - Target URL.
 * @param {typeof fetch} [fetchImpl=globalThis.fetch] - Fetch implementation (used for `https://` or injected mocks).
 * @returns {Promise<Buffer | null>} Response bytes, or `null` if unavailable.
 */
export async function fetchBuffer(url, fetchImpl = globalThis.fetch) {
  if (url.startsWith("file://")) {
    const fsPath = url.replace(/^file:\/\//, "");
    if (!fs.existsSync(fsPath)) return null;
    return fs.readFileSync(fsPath);
  }
  if (url.startsWith("http://") && fetchImpl === globalThis.fetch) {
    return new Promise((resolve) => {
      const req = http.get(
        url,
        {
          agent: keepAliveHttpAgent,
          headers: { "User-Agent": "upkg/0.3.0 (+https://upkg.uplang.dev)" },
        },
        (res) => {
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            res.resume();
            resolve(null);
            return;
          }
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve(Buffer.concat(chunks)));
        }
      );
      req.on("error", () => resolve(null));
    });
  }
  try {
    const resp = await fetchImpl(url, {
      headers: { "User-Agent": "upkg/0.3.0 (+https://upkg.uplang.dev)" },
    });
    if (!resp.ok) return null;
    return Buffer.from(await resp.arrayBuffer());
  } catch {
    return null;
  }
}

/**
 * Create a deterministic POSIX ustar `.tar.gz` buffer from all non-ignored files inside `dirPath`.
 *
 * @param {string} dirPath - Source directory to archive.
 * @param {string} [prefix="package/"] - Top-level archive prefix directory.
 * @returns {Buffer} Gzipped tar archive bytes.
 */
export function createTarGzFromDir(dirPath, prefix = "package/") {
  const ignored = new Set([".git", "node_modules", ".DS_Store", ".upkg-tmp"]);
  const relFiles = [];
  const walk = (rel) => {
    const cur = rel ? path.join(dirPath, ...rel.split("/")) : dirPath;
    const ents = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => asciiCompare(a.name, b.name));
    for (const ent of ents) {
      if (ignored.has(ent.name)) continue;
      const next = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(next);
      else if (ent.isFile()) relFiles.push(next);
    }
  };
  walk("");

  const blocks = [];
  const mtime = "00000000000";
  for (const rel of relFiles) {
    const data = fs.readFileSync(path.join(dirPath, ...rel.split("/")));
    const header = Buffer.alloc(512, 0);
    header.write(`${prefix}${rel}`, 0, 100, "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write(`${mtime}\0`, 136, 12, "ascii");
    header.write("        ", 148, 8, "ascii");
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let chksum = 0;
    for (let i = 0; i < 512; i++) chksum += header[i];
    header.write(`${chksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(header);
    const padLen = Math.ceil(data.length / 512) * 512;
    const body = Buffer.alloc(padLen, 0);
    data.copy(body);
    blocks.push(body);
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

/**
 * Verify SHA-256 of a `.tar.gz` buffer, decompress and extract POSIX ustar entries in-process,
 * ingest into the content-addressable store, and materialize into `destDir` via hardlinks.
 *
 * @param {Buffer} tarGzBuf - Compressed `.tar.gz` archive bytes.
 * @param {string} expectedSha256 - Expected hex SHA-256 digest (optional `sha256:` prefix), or `""`.
 * @param {ContentStore} store - Target content-addressable store.
 * @param {string} destDir - Checkout destination directory to materialize via hardlinks.
 * @returns {{integrity: string, storePath: string, deduplicated: boolean, fileCount: number}}
 *   Extraction and CAS ingestion summary.
 */
export function extractTarGzToCas(tarGzBuf, expectedSha256, store, destDir) {
  if (expectedSha256) {
    const exp = String(expectedSha256).trim().toLowerCase().replace(/^sha256:/, "");
    const actual = crypto.createHash("sha256").update(tarGzBuf).digest("hex");
    if (actual !== exp) {
      const err = new Error(`Tarball SHA-256 mismatch (expected ${exp}, got ${actual})`);
      err.code = "EINTEGRITY";
      throw err;
    }
  }

  const tarBuf = zlib.gunzipSync(tarGzBuf);
  const rawEntries = [];
  let off = 0;
  while (off + 512 <= tarBuf.length) {
    if (tarBuf[off] === 0) break;
    const nameEnd = tarBuf.indexOf(0, off);
    const name = tarBuf.subarray(off, nameEnd >= 0 && nameEnd < off + 100 ? nameEnd : off + 100).toString("utf8");
    const pfxEnd = tarBuf.indexOf(0, off + 345);
    const pfx = tarBuf.subarray(off + 345, pfxEnd >= 0 && pfxEnd < off + 500 ? pfxEnd : off + 500).toString("utf8");
    const fullName = (pfx ? `${pfx}/${name}` : name).replace(/^\.\//, "");
    const szStr = tarBuf.subarray(off + 124, off + 136).toString("ascii").replace(/\0.*$/, "").trim();
    const size = szStr ? parseInt(szStr, 8) : 0;
    const typeflag = tarBuf[off + 156];
    const dataOff = off + 512;
    if ((typeflag === 0 || typeflag === 48) && fullName && !fullName.endsWith("/")) {
      rawEntries.push({ rel: fullName, data: tarBuf.subarray(dataOff, dataOff + size) });
    }
    off = dataOff + Math.ceil(size / 512) * 512;
  }

  if (rawEntries.length === 0) {
    throw new Error("Tar archive contained no regular files");
  }

  let commonPrefix = "";
  let canStrip = true;
  for (const ent of rawEntries) {
    const sl = ent.rel.indexOf("/");
    if (sl <= 0) {
      canStrip = false;
      break;
    }
    const seg = ent.rel.slice(0, sl + 1);
    if (!commonPrefix) commonPrefix = seg;
    else if (commonPrefix !== seg) {
      canStrip = false;
      break;
    }
  }

  const normalized = rawEntries.map((ent) => {
    const rel = canStrip && commonPrefix ? ent.rel.slice(commonPrefix.length) : ent.rel;
    if (!rel || rel.startsWith("/") || rel.split("/").includes("..")) {
      throw new Error(`Unsafe tar entry path: ${rel}`);
    }
    return { rel, data: ent.data };
  });
  normalized.sort((a, b) => asciiCompare(a.rel, b.rel));

  const treeHash = crypto.createHash("sha256");
  treeHash.update("upkg-tree-v1\n");
  for (const ent of normalized) {
    treeHash.update(`F ${ent.rel} ${ent.data.length}\n`);
    treeHash.update(ent.data);
    treeHash.update("\n");
  }
  const integrity = `sha256:${treeHash.digest("hex")}`;
  const storePath = store.objectPath(integrity);
  let deduplicated = fs.existsSync(storePath);

  if (!deduplicated) {
    fs.mkdirSync(store.storeRoot, { recursive: true });
    const tmpDir = `${storePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    fs.mkdirSync(tmpDir, { recursive: true });
    for (const ent of normalized) {
      const dst = path.join(tmpDir, ...ent.rel.split("/"));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, ent.data);
    }
    try {
      fs.renameSync(tmpDir, storePath);
    } catch {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      deduplicated = true;
    }
  }

  if (destDir) {
    store.materialize(integrity, destDir, "hardlink");
  }
  return { integrity, storePath, deduplicated, fileCount: normalized.length };
}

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
  if (url.startsWith("http://") && fetchImpl === globalThis.fetch) {
    const buf = await fetchBuffer(url, fetchImpl);
    return buf ? buf.toString("utf8") : null;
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
        spec: doc.spec || doc.repo || "",
        description: doc.description || "",
        advisories: Array.isArray(doc.advisories) ? doc.advisories : [],
        releases,
      };
      this.registryCache.set(key, meta);
      if (meta.repo) this.registryByRepo.set(canonicalRemoteBase(meta.repo), meta);
      fs.mkdirSync(path.dirname(diskMetaPath), { recursive: true });
      fs.writeFileSync(diskMetaPath, JSON.stringify(meta), "utf8");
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
    const uniq = [...new Set(names.map((n) => String(n || "").trim().toLowerCase()).filter((n) => n && !this.registryCache.has(n)))];
    if (uniq.length === 0) return;
    await Promise.all(uniq.map((n) => this.lookupRegistry(n, opts)));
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

    if (this.registryByRepo.has(canonRepo)) {
      const regMeta = this.registryByRepo.get(canonRepo);
      if (regMeta && regMeta.releases && Object.keys(regMeta.releases).length > 0 && regMeta.versions.length > 0) {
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

    // Sparse registry tarball release path (zero git/tar/curl subprocesses!)
    const regMeta = this.registryByRepo.get(target.canonRepo) || (target.registryName ? this.registryCache.get(target.registryName.toLowerCase()) : null);
    const relKey = target.ref || (regMeta && regMeta.versions && regMeta.versions[0]) || "";
    const release = regMeta && regMeta.releases && relKey ? regMeta.releases[relKey] : null;
    if (release && release.tarball) {
      const cacheDir = path.join(this.cacheRoot, `${target.canonRepo}@${sanitizePathToken(relKey)}`);
      const commit = String(release.sha256 || "").replace(/^sha256:/, "") || crypto.createHash("sha256").update(`${target.canonRepo}@${relKey}`).digest("hex");
      let integrity = "";
      if (fs.existsSync(path.join(cacheDir, "upkg.toml"))) {
        this.stats.cacheHits++;
        integrity = opts.skipIntegrity ? "" : hashDirectory(cacheDir);
      } else {
        if (opts.offline && !release.tarball.startsWith("file://")) {
          throw new Error(`Package '${target.name}@${relKey}' is not cached for --offline mode`);
        }
        this.stats.httpRequests++;
        const gzBuf = await fetchBuffer(release.tarball, this.fetchImpl);
        if (!gzBuf) {
          throw new Error(`Failed to download tarball for '${target.name}@${relKey}' from ${release.tarball}`);
        }
        this.stats.bytesDownloaded += gzBuf.length;
        const ex = extractTarGzToCas(gzBuf, release.sha256 || "", this.store, cacheDir);
        this.stats.tarballsExtracted++;
        if (ex.deduplicated) this.stats.casDedupeHits++;
        integrity = ex.integrity;
      }
      const manifest = readManifest(cacheDir) || parseManifest(`[package]\nname = "${target.name}"\nversion = "${(release.version || relKey).replace(/^v/, "")}"\n`);
      return { dirPath: cacheDir, commit, integrity, manifest };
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
