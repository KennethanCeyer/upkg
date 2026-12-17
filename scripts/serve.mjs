/**
 * @fileoverview Local static preview server for built `upkg.uplang.dev` assets.
 * Resolves clean dotted package routes (`/p/up.num` -> `/p/up.num/index.html` and `/p/up.num.json`),
 * blocks path traversal (`403`), rejects malformed percent-encoding (`400`), and sets MIME headers.
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const defaultDistDir = path.join(rootDir, "dist");
const port = Number(process.env.PORT || 4173);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".png": "image/png",
};

/**
 * Verify that `candidate` lies inside `root` without escaping via `..` traversal.
 *
 * @param {string} root - Resolved root directory.
 * @param {string} candidate - Candidate resolved file path.
 * @returns {boolean} `true` if `candidate` is contained inside `root`.
 */
function isInsideRoot(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Resolve an incoming HTTP request path to an on-disk file within `distDir`.
 *
 * @param {string} distDir - Static distribution root directory.
 * @param {string} reqUrl - Raw request URL (may include query string).
 * @returns {{status: 200 | 400 | 403 | 404, filePath: string | null}} HTTP status and resolved file path.
 */
export function resolveStaticFile(distDir, reqUrl) {
  const rawPath = (reqUrl || "/").split("?")[0];
  let urlPath;
  try {
    urlPath = decodeURIComponent(rawPath);
  } catch {
    return { status: 400, filePath: null };
  }
  const absRoot = path.resolve(distDir);
  const relPath = urlPath.replace(/^\/+/, "");
  const direct = path.resolve(absRoot, relPath);
  if (!isInsideRoot(absRoot, direct)) {
    return { status: 403, filePath: null };
  }

  const candidates = [
    direct,
    path.join(direct, "index.html"),
    path.join(absRoot, "index.html"),
  ];
  for (const fp of candidates) {
    if (isInsideRoot(absRoot, fp) && fs.existsSync(fp) && fs.statSync(fp).isFile()) {
      return { status: 200, filePath: fp };
    }
  }
  return { status: 404, filePath: null };
}

/**
 * Create an HTTP preview server serving static files from `distDir`.
 *
 * @param {string} [distDir=defaultDistDir] - Built distribution directory.
 * @returns {http.Server} Configured Node HTTP server instance.
 */
export function createPreviewServer(distDir = defaultDistDir) {
  return http.createServer((req, res) => {
    const resolved = resolveStaticFile(distDir, req.url);
    if (resolved.status !== 200 || !resolved.filePath) {
      res.writeHead(resolved.status, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(resolved.status === 400 ? "Bad Request" : resolved.status === 403 ? "Forbidden" : "Not Found");
      return;
    }
    const ext = path.extname(resolved.filePath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Cache-Control": "no-cache",
    });
    fs.createReadStream(resolved.filePath).pipe(res);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const server = createPreviewServer(defaultDistDir);
  server.listen(port, "127.0.0.1", () => {
    console.log(`Serving ${defaultDistDir} at http://127.0.0.1:${port}`);
  });
}
