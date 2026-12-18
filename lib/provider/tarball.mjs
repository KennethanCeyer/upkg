/**
 * @fileoverview HTTP keep-alive transport and in-process POSIX ustar `.tar.gz` archival,
 * SHA-256/SHA-512 integrity verification, tampered-archive quarantine, and atomic CAS extraction.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";

import { withCacheLock } from "../integrity.mjs";
import { asciiCompare } from "../semver.mjs";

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
 * Create a deterministic POSIX ustar `.tar.gz` buffer from all non-ignored files inside `dirPath`.
 *
 * @param {string} dirPath - Source directory to archive.
 * @param {string} [prefix="package/"] - Top-level archive prefix directory.
 * @param {string[]} [explicitFiles] - Optional explicit sorted relative file list to archive.
 * @returns {Buffer} Gzipped tar archive bytes.
 */
export function createTarGzFromDir(dirPath, prefix = "package/", explicitFiles) {
  let relFiles = explicitFiles;
  if (!relFiles) {
    const ignored = new Set([".git", "node_modules", ".DS_Store", ".upkg-tmp"]);
    relFiles = [];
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
  }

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
 * Verify a `.tar.gz` buffer against an expected SHA-256 or SHA-512 digest, quarantining
 * the tampered payload into `store.quarantineRoot` on mismatch.
 *
 * @param {Buffer} tarGzBuf - Archive bytes.
 * @param {string} expectedDigest - Expected hex digest (optional `sha256:` or `sha512:` prefix).
 * @param {import("../integrity.mjs").ContentStore} [store] - Optional ContentStore for quarantine logging.
 * @returns {void}
 */
export function verifyTarballDigest(tarGzBuf, expectedDigest, store) {
  if (!expectedDigest) return;
  const raw = String(expectedDigest).trim().toLowerCase();
  const algo = raw.startsWith("sha512:") ? "sha512" : "sha256";
  const exp = raw.replace(/^(sha256|sha512):/, "");
  const actual = crypto.createHash(algo).update(tarGzBuf).digest("hex");
  if (actual !== exp) {
    if (store && store.quarantineRoot) {
      fs.mkdirSync(store.quarantineRoot, { recursive: true });
      const qPath = path.join(store.quarantineRoot, `tarball-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.tar.gz`);
      fs.writeFileSync(qPath, tarGzBuf);
      fs.writeFileSync(
        `${qPath}.reason.json`,
        JSON.stringify({ expected: `${algo}:${exp}`, actual: `${algo}:${actual}`, quarantinedAt: new Date().toISOString() }, null, 2),
        "utf8"
      );
    }
    const label = algo === "sha512" ? "SHA-512" : "SHA-256";
    const err = new Error(`Tarball ${label} mismatch (expected ${exp}, got ${actual})`);
    err.code = "EINTEGRITY";
    throw err;
  }
}

/**
 * Parse a decompressed POSIX ustar tar buffer into validated normalized relative entries.
 *
 * @param {Buffer} tarBuf - Uncompressed tar bytes.
 * @returns {Array<{rel: string, data: Buffer}>} Sorted validated file entries.
 */
function parseUstarEntries(tarBuf) {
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

  for (const ent of rawEntries) {
    if (!ent.rel || ent.rel.startsWith("/") || ent.rel.split("/").includes("..")) {
      throw new Error(`Unsafe tar entry path: ${ent.rel}`);
    }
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
  return normalized;
}

/**
 * Verify SHA-256/SHA-512 of a `.tar.gz` buffer, decompress and extract POSIX ustar entries in-process,
 * atomically ingest into the content-addressable store under a cache lock, and materialize via hardlinks.
 *
 * @param {Buffer} tarGzBuf - Compressed `.tar.gz` archive bytes.
 * @param {string} expectedSha256 - Expected hex SHA-256/SHA-512 digest, or `""`.
 * @param {import("../integrity.mjs").ContentStore} store - Target content-addressable store.
 * @param {string} destDir - Checkout destination directory to materialize via hardlinks.
 * @returns {{integrity: string, integritySha512: string, storePath: string, deduplicated: boolean, fileCount: number}}
 *   Extraction and CAS ingestion summary.
 */
export function extractTarGzToCas(tarGzBuf, expectedSha256, store, destDir) {
  verifyTarballDigest(tarGzBuf, expectedSha256, store);
  const normalized = parseUstarEntries(zlib.gunzipSync(tarGzBuf));

  const tree256 = crypto.createHash("sha256").update("upkg-tree-v1\n");
  const tree512 = crypto.createHash("sha512").update("upkg-tree-v1\n");
  for (const ent of normalized) {
    const hdr = `F ${ent.rel} ${ent.data.length}\n`;
    tree256.update(hdr).update(ent.data).update("\n");
    tree512.update(hdr).update(ent.data).update("\n");
  }
  const integrity = `sha256:${tree256.digest("hex")}`;
  const integritySha512 = `sha512:${tree512.digest("hex")}`;
  const storePath = store.objectPath(integrity);
  let deduplicated = fs.existsSync(storePath);

  if (!deduplicated) {
    const lockFile = path.join(store.storeRoot, ".locks", `${integrity.slice(7)}.lock`);
    withCacheLock(lockFile, () => {
      if (fs.existsSync(storePath)) {
        deduplicated = true;
        return;
      }
      fs.mkdirSync(store.storeRoot, { recursive: true });
      const tmpDir = `${storePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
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
    });
  }

  if (destDir) {
    store.materialize(integrity, destDir, "hardlink");
  }
  return { integrity, integritySha512, storePath, deduplicated, fileCount: normalized.length };
}
