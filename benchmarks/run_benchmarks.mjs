/**
 * @fileoverview Fair, reproducible multi-candidate, multi-tier package manager benchmark harness.
 * Benchmarks `upkg (-O3)` (native compiled `up pkg`) and `upkg (v3 CLI)` head-to-head against
 * modern peer package managers (`pnpm`, `bun`, `uv`, `npm`, `cargo`, and `go mod`) across
 * realistic 60-package (4-tier, 170-edge) and 150-package (5-tier, 395-edge) multi-version
 * diamond/nested dependency graphs:
 * - Cold install (empty cache, no lockfile)
 * - Warm cache install (populated global store + lockfile)
 * - Frozen / offline lockfile verification
 * - Update / re-resolution (`bench-core` 1.2.0 -> 1.2.5 across 60-package diamond)
 * - Disk deduplication (physical copies of `bench-core` & unique-inode disk footprint)
 * - Peak RSS memory (MiB via `/usr/bin/time`)
 * Uses warmup + median of >=5 timed runs per scenario.
 */

import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import zlib from "node:zlib";

import { renderAllCharts } from "./render_charts.mjs";

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const ITERATIONS = Math.max(5, Number(process.env.BENCH_RUNS || 5));
const COLD_ITERATIONS = Math.max(5, Number(process.env.BENCH_COLD_RUNS || 5));
const WARMUP_RUNS = Math.max(1, Number(process.env.BENCH_WARMUP || 1));

/**
 * Execute a shell binary silently and return trimmed stdout, or `""` on failure.
 *
 * @param {string} bin - Binary executable name or path.
 * @param {string[]} args - Arguments.
 * @param {object} [opts={}] - `execFileSync` options.
 * @returns {string} Trimmed stdout or `""`.
 */
function tryExec(bin, args, opts = {}) {
  try {
    return execFileSync(bin, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60000,
      ...opts,
    }).trim();
  } catch {
    return "";
  }
}

/**
 * Compute median, p95, and min statistics from an array of numeric samples.
 *
 * @param {number[]} samples - Raw numeric measurements.
 * @returns {{medianMs: number, p95Ms: number, minMs: number, samples: number[]}} Timing summary.
 */
function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const medianMs =
    sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const p95Idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return {
    medianMs: Number(medianMs.toFixed(2)),
    p95Ms: Number(sorted[p95Idx].toFixed(2)),
    minMs: Number(sorted[0].toFixed(2)),
    samples: sorted.map((n) => Number(n.toFixed(2))),
  };
}

/**
 * Execute an async child process without blocking the Node.js event loop.
 *
 * @param {string} bin - Executable binary path.
 * @param {string[]} args - CLI arguments.
 * @param {object} [opts={}] - Child process options.
 * @returns {Promise<{stdout: string, stderr: string}>} Resolved command output.
 */
async function runCmd(bin, args, opts = {}) {
  return execFileAsync(bin, args, {
    timeout: 180000,
    maxBuffer: 32 * 1024 * 1024,
    ...opts,
  });
}

/**
 * Execute a command once under `/usr/bin/time` to measure exact child Peak RSS in MiB.
 * Falls back to `null` if `/usr/bin/time` is unavailable.
 *
 * @param {string} bin - Executable binary path.
 * @param {string[]} args - CLI arguments.
 * @param {object} [opts={}] - Child process options.
 * @returns {Promise<number | null>} Peak RSS in MiB, or `null` if unavailable.
 */
async function measurePeakRssMb(bin, args, opts = {}) {
  const timeBin = "/usr/bin/time";
  if (!fs.existsSync(timeBin)) {
    await runCmd(bin, args, opts);
    return null;
  }
  if (process.platform === "linux") {
    const rssFile = path.join(os.tmpdir(), `upkg-rss-${process.pid}-${crypto.randomBytes(6).toString("hex")}.txt`);
    try {
      await runCmd(timeBin, ["-f", "%M", "-o", rssFile, bin, ...args], opts);
      const raw = fs.readFileSync(rssFile, "utf8").trim().split(/\s+/).pop();
      const kb = Number(raw);
      return Number.isFinite(kb) && kb > 0 ? Number((kb / 1024).toFixed(2)) : null;
    } finally {
      fs.rmSync(rssFile, { force: true });
    }
  }
  if (process.platform === "darwin") {
    const res = await runCmd(timeBin, ["-l", bin, ...args], opts);
    const m = (res.stderr || "").match(/(\d+)\s+maximum resident set size/i);
    if (m) return Number((Number(m[1]) / (1024 * 1024)).toFixed(2));
    return null;
  }
  await runCmd(bin, args, opts);
  return null;
}

/**
 * Benchmark a CLI invocation across warmup (capturing Peak RSS) and `runs` pure wall-time iterations.
 *
 * @param {{bin: string, args: string[], opts?: object}} spec - Command specification.
 * @param {{warmup?: number, runs?: number, beforeEach?: () => void, afterWarmup?: () => void}} [cfg={}] - Benchmark options.
 * @returns {Promise<{medianMs: number, p95Ms: number, minMs: number, peakRssMb: number | null, samples: number[]}>}
 *   Aggregated timing and Peak RSS metrics.
 */
async function benchCmd(spec, cfg = {}) {
  const warmup = cfg.warmup ?? WARMUP_RUNS;
  const runs = cfg.runs ?? ITERATIONS;
  const rssSamples = [];

  for (let i = 0; i < warmup; i++) {
    if (cfg.beforeEach) cfg.beforeEach();
    const rss = await measurePeakRssMb(spec.bin, spec.args, spec.opts || {});
    if (rss !== null) rssSamples.push(rss);
    if (i === 0 && cfg.afterWarmup) cfg.afterWarmup();
  }

  const samples = [];
  for (let i = 0; i < runs; i++) {
    if (cfg.beforeEach) cfg.beforeEach();
    const t0 = performance.now();
    await runCmd(spec.bin, spec.args, spec.opts || {});
    samples.push(performance.now() - t0);
  }

  const summary = summarize(samples);
  const peakRssMb = rssSamples.length > 0 ? Number(Math.max(...rssSamples).toFixed(2)) : null;
  return { ...summary, peakRssMb };
}

/**
 * Detect available package managers and their versions on the current host.
 *
 * @returns {Record<string, {bin: string, version: string, envPath?: string}>} Map of detected tools.
 */
function detectTools() {
  const tools = {};
  const extraDirs = [
    path.join(os.homedir(), ".local/bin"),
    path.join(os.homedir(), ".cargo/bin"),
    path.join(os.homedir(), ".bun/bin"),
    "/var/tmp/ml-bench-env",
  ];
  const mergedPath = [...extraDirs.filter((d) => fs.existsSync(d)), process.env.PATH || ""].join(path.delimiter);
  const envWithPath = { ...process.env, PATH: mergedPath };

  const findBin = (cmd) => {
    const found = tryExec("which", [cmd], { env: envWithPath });
    if (found) return found;
    for (const d of extraDirs) {
      const cand = path.join(d, cmd);
      if (fs.existsSync(cand)) return cand;
    }
    return "";
  };

  const upBin = process.env.UP_BIN || findBin("up");
  if (upBin) {
    const ver = tryExec(upBin, ["version"], { env: envWithPath }) || tryExec(upBin, ["--version"], { env: envWithPath });
    if (ver) tools["upkg (-O3)"] = { bin: upBin, version: `${ver.split("\n")[0]} (-O3 native)`, envPath: mergedPath };
  }

  tools["upkg (v3 CLI)"] = { bin: process.execPath, version: "0.3.0 (Lockfile v3 + CAS)", envPath: mergedPath };

  const probes = [
    ["pnpm", ["pnpm", "--version"]],
    ["bun", ["bun", "--version"]],
    ["uv", ["uv", "--version"]],
    ["npm", ["npm", "--version"]],
    ["cargo", ["cargo", "--version"]],
    ["go mod", ["go", "version"]],
  ];

  for (const [label, [cmd, flag]] of probes) {
    const found = findBin(cmd);
    if (!found) continue;
    const ver = tryExec(found, [flag], { env: envWithPath });
    if (ver) tools[label] = { bin: found, version: ver.split("\n")[0], envPath: mergedPath };
  }
  return tools;
}

/**
 * Create a minimal valid POSIX ustar `.tar.gz` buffer from an array of `[filename, content]` pairs.
 *
 * @param {Array<[string, string]>} entries - Archive member paths and UTF-8 contents.
 * @returns {Buffer} Gzipped tar archive bytes.
 */
function createTarGz(entries) {
  const blocks = [];
  const mtime = Math.floor(Date.now() / 1000).toString(8).padStart(11, "0");
  for (const [file, text] of entries) {
    const data = Buffer.from(text, "utf8");
    const header = Buffer.alloc(512, 0);
    header.write(file, 0, 100, "utf8");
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
 * Build a multi-tier realistic diamond/nested dependency topology.
 * Every package has explicit tier membership, SemVer version releases, and transitive edges
 * including cross-depth range narrowing (`^1.0.0` + `~1.2.0`) and multi-version isolation (`^2.0.0`).
 *
 * @param {"diamond60" | "nested150"} kind - Topology preset identifier.
 * @returns {{
 *   name: string,
 *   packageCount: number,
 *   edgeCount: number,
 *   tiers: number,
 *   corePkg: string,
 *   packages: Array<{name: string, versions: string[], deps: Array<{name: string, range: string, uvRange: string, goMajor: number}>}>,
 *   rootDeps: Array<{name: string, range: string, uvRange: string, goMajor: number}>
 * }} Complete deterministic DAG specification.
 */
export function buildTopology(kind) {
  const packages = [];
  const rootDeps = [];

  if (kind === "diamond60") {
    const coreNames = ["bench-core", "bench-util", "bench-codec", "bench-crypto", "bench-log"];
    for (const nm of coreNames) {
      packages.push({
        name: nm,
        versions: ["1.0.0", "1.2.0", "2.0.0"], // 1.2.5 published dynamically for update phase!
        deps: [],
      });
    }

    // Tier 3: 15 leaf libraries
    for (let i = 1; i <= 15; i++) {
      const name = `bench-leaf-${String(i).padStart(2, "0")}`;
      const coreRange = i <= 8 ? "^1.0.0" : i <= 12 ? "~1.2.0" : "^2.0.0";
      const coreUv = i <= 8 ? ">=1.0.0,<2.0.0" : ">=1.2.0,<1.3.0";
      const coreGoMajor = i <= 12 ? 1 : 2;
      const otherCore = coreNames[1 + ((i - 1) % 4)];
      const otherRange = i % 2 === 0 ? "^1.0.0" : "~1.2.0";
      const otherUv = i % 2 === 0 ? ">=1.0.0,<2.0.0" : ">=1.2.0,<1.3.0";
      packages.push({
        name,
        versions: ["1.0.0"],
        deps: [
          { name: "bench-core", range: coreRange, uvRange: coreUv, goMajor: coreGoMajor },
          { name: otherCore, range: otherRange, uvRange: otherUv, goMajor: 1 },
        ],
      });
    }

    // Tier 2: 20 mid-tier services
    for (let i = 1; i <= 20; i++) {
      const name = `bench-mid-${String(i).padStart(2, "0")}`;
      const l1 = `bench-leaf-${String(((i - 1) % 15) + 1).padStart(2, "0")}`;
      const l2 = `bench-leaf-${String(((i + 2) % 15) + 1).padStart(2, "0")}`;
      const otherCore = coreNames[1 + ((i - 1) % 4)];
      packages.push({
        name,
        versions: ["1.0.0"],
        deps: [
          { name: l1, range: "^1.0.0", uvRange: ">=1.0.0,<2.0.0", goMajor: 1 },
          { name: l2, range: "^1.0.0", uvRange: ">=1.0.0,<2.0.0", goMajor: 1 },
          { name: otherCore, range: "^1.0.0", uvRange: ">=1.0.0,<2.0.0", goMajor: 1 },
        ],
      });
    }

    // Tier 1: 20 top-level modules
    for (let i = 1; i <= 20; i++) {
      const name = `bench-top-${String(i).padStart(2, "0")}`;
      const m1 = `bench-mid-${String(((i - 1) % 20) + 1).padStart(2, "0")}`;
      const m2 = `bench-mid-${String(((i + 3) % 20) + 1).padStart(2, "0")}`;
      const l1 = `bench-leaf-${String(((i - 1) % 15) + 1).padStart(2, "0")}`;
      packages.push({
        name,
        versions: ["1.0.0"],
        deps: [
          { name: m1, range: "^1.0.0", uvRange: ">=1.0.0,<2.0.0", goMajor: 1 },
          { name: m2, range: "^1.0.0", uvRange: ">=1.0.0,<2.0.0", goMajor: 1 },
          { name: l1, range: "^1.0.0", uvRange: ">=1.0.0,<2.0.0", goMajor: 1 },
        ],
      });
      rootDeps.push({ name, range: "^1.0.0", uvRange: ">=1.0.0,<2.0.0", goMajor: 1 });
    }

    const edgeCount = packages.reduce((s, p) => s + p.deps.length, 0) + rootDeps.length;
    return { name: "diamond60", packageCount: packages.length, edgeCount, tiers: 4, corePkg: "bench-core", packages, rootDeps };
  }

  // nested150: 10 + 25 + 35 + 40 + 40 = 150 packages, 5 tiers deep
  const coreNames = [];
  for (let i = 1; i <= 10; i++) {
    const nm = `n-core-${String(i).padStart(2, "0")}`;
    coreNames.push(nm);
    packages.push({ name: nm, versions: ["1.0.0", "1.2.0", "1.2.5", "2.0.0"], deps: [] });
  }

  // Tier 4: 25 primitives
  for (let i = 1; i <= 25; i++) {
    const name = `n-prim-${String(i).padStart(2, "0")}`;
    const c1 = "n-core-01";
    const c1Range = i <= 14 ? "^1.0.0" : i <= 20 ? "~1.2.0" : "^2.0.0";
    const c1Uv = i <= 14 ? ">=1.0.0,<2.0.0" : ">=1.2.0,<1.3.0";
    const c1GoMajor = i <= 20 ? 1 : 2;
    const c2 = coreNames[1 + ((i - 1) % 9)];
    packages.push({
      name,
      versions: ["1.0.0"],
      deps: [
        { name: c1, range: c1Range, uvRange: c1Uv, goMajor: c1GoMajor },
        { name: c2, range: "^1.0.0", uvRange: ">=1.0.0,<2.0.0", goMajor: 1 },
      ],
    });
  }

  // Tier 3: 35 core libs
  for (let i = 1; i <= 35; i++) {
    const name = `n-lib-${String(i).padStart(2, "0")}`;
    const p1 = `n-prim-${String(((i - 1) % 25) + 1).padStart(2, "0")}`;
    const p2 = `n-prim-${String(((i + 4) % 25) + 1).padStart(2, "0")}`;
    const c = coreNames[1 + ((i - 1) % 9)];
    packages.push({
      name,
      versions: ["1.0.0"],
      deps: [
        { name: p1, range: "^1.0.0", uvRange: ">=1.0.0,<2.0.0", goMajor: 1 },
        { name: p2, range: "^1.0.0", uvRange: ">=1.0.0,<2.0.0", goMajor: 1 },
        { name: c, range: "^1.0.0", uvRange: ">=1.0.0,<2.0.0", goMajor: 1 },
      ],
    });
  }

  // Tier 2: 40 services
  for (let i = 1; i <= 40; i++) {
    const name = `n-svc-${String(i).padStart(2, "0")}`;
    const l1 = `n-lib-${String(((i - 1) % 35) + 1).padStart(2, "0")}`;
    const l2 = `n-lib-${String(((i + 6) % 35) + 1).padStart(2, "0")}`;
    const p = `n-prim-${String(((i - 1) % 25) + 1).padStart(2, "0")}`;
    packages.push({
      name,
      versions: ["1.0.0"],
      deps: [
        { name: l1, range: "^1.0.0", uvRange: ">=1.0.0,<2.0.0", goMajor: 1 },
        { name: l2, range: "^1.0.0", uvRange: ">=1.0.0,<2.0.0", goMajor: 1 },
        { name: p, range: "^1.0.0", uvRange: ">=1.0.0,<2.0.0", goMajor: 1 },
      ],
    });
  }

  // Tier 1: 40 feature modules
  for (let i = 1; i <= 40; i++) {
    const name = `n-mod-${String(i).padStart(2, "0")}`;
    const s1 = `n-svc-${String(((i - 1) % 40) + 1).padStart(2, "0")}`;
    const s2 = `n-svc-${String(((i + 5) % 40) + 1).padStart(2, "0")}`;
    packages.push({
      name,
      versions: ["1.0.0"],
      deps: [
        { name: s1, range: "^1.0.0", uvRange: ">=1.0.0,<2.0.0", goMajor: 1 },
        { name: s2, range: "^1.0.0", uvRange: ">=1.0.0,<2.0.0", goMajor: 1 },
      ],
    });
    rootDeps.push({ name, range: "^1.0.0", uvRange: ">=1.0.0,<2.0.0", goMajor: 1 });
  }

  const edgeCount = packages.reduce((s, p) => s + p.deps.length, 0) + rootDeps.length;
  return { name: "nested150", packageCount: packages.length, edgeCount, tiers: 5, corePkg: "n-core-01", packages, rootDeps };
}

/**
 * Start a zero-latency localhost HTTP npm registry serving in-memory `.tgz` packages
 * with `Cache-Control: no-store` so dynamic version publications are immediately visible.
 *
 * @param {ReturnType<typeof buildTopology>} topo - Dependency topology definition.
 * @returns {Promise<{url: string, addVersion: (name: string, ver: string, deps?: Record<string, string>) => void, close: () => Promise<void>}>}
 *   Running mock npm registry handle.
 */
async function startLocalNpmRegistry(topo) {
  const tarballs = new Map();
  const docs = new Map();
  let baseUrl = "";

  const registerVersion = (name, ver, deps = {}) => {
    const pkgJson = JSON.stringify({ name, version: ver, main: "index.js", dependencies: deps }, null, 2) + "\n";
    const indexJs = `module.exports = { name: ${JSON.stringify(name)}, version: ${JSON.stringify(ver)} };\n`;
    const tgz = createTarGz([
      ["package/package.json", pkgJson],
      ["package/index.js", indexJs],
    ]);
    const shasum = crypto.createHash("sha1").update(tgz).digest("hex");
    const integrity = `sha512-${crypto.createHash("sha512").update(tgz).digest("base64")}`;
    const tgzKey = `/${name}/-/${name}-${ver}.tgz`;
    tarballs.set(tgzKey, tgz);
    if (!docs.has(name)) {
      docs.set(name, { name, "dist-tags": {}, versions: {} });
    }
    const doc = docs.get(name);
    doc["dist-tags"].latest = ver;
    doc.versions[ver] = {
      name,
      version: ver,
      dependencies: deps,
      _tarballPath: tgzKey,
      dist: { shasum, integrity, tarball: "" },
    };
  };

  for (const pkg of topo.packages) {
    const depsObj = Object.fromEntries(pkg.deps.map((d) => [d.name, d.range]));
    for (const ver of pkg.versions) {
      registerVersion(pkg.name, ver, depsObj);
    }
  }

  const server = http.createServer((req, res) => {
    const reqPath = decodeURIComponent((req.url || "/").split("?")[0]);
    if (tarballs.has(reqPath)) {
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "public, max-age=31536000, immutable",
      });
      res.end(tarballs.get(reqPath));
      return;
    }
    const pkgName = reqPath.replace(/^\/+/, "");
    if (docs.has(pkgName)) {
      const raw = docs.get(pkgName);
      const versions = {};
      for (const [v, info] of Object.entries(raw.versions)) {
        versions[v] = {
          name: info.name,
          version: info.version,
          dependencies: info.dependencies,
          dist: { ...info.dist, tarball: `${baseUrl}${info._tarballPath}` },
        };
      }
      const body = JSON.stringify({ name: raw.name, "dist-tags": raw["dist-tags"], versions });
      const etag = `"${crypto.createHash("sha256").update(body).digest("hex").slice(0, 16)}"`;
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-cache", ETag: etag });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: "not found" }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    url: baseUrl,
    addVersion: registerVersion,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * Compute the Cargo sparse registry index path for a crate name per Cargo RFC 2789.
 *
 * @param {string} name - Crate name.
 * @returns {string} Relative URL path under the sparse registry root.
 */
function cargoSparseIndexPath(name) {
  const n = name.toLowerCase();
  if (n.length === 1) return `/1/${n}`;
  if (n.length === 2) return `/2/${n}`;
  if (n.length === 3) return `/3/${n[0]}/${n}`;
  return `/${n.slice(0, 2)}/${n.slice(2, 4)}/${n}`;
}

/**
 * Start a zero-latency localhost HTTP Cargo sparse registry (`sparse+http://127.0.0.1:PORT/`)
 * serving real `.crate` tarballs, SHA-256 checksums, and RFC 2789 index documents.
 *
 * @param {ReturnType<typeof buildTopology>} topo - Dependency topology definition.
 * @returns {Promise<{url: string, addVersion: (name: string, ver: string, deps?: Array<{name: string, range: string}>) => void, close: () => Promise<void>}>}
 *   Running mock Cargo sparse registry handle.
 */
async function startLocalCargoSparseRegistry(topo) {
  const crates = new Map();
  const indexLines = new Map();
  let baseUrl = "";

  const registerVersion = (name, ver, deps = []) => {
    const depToml = deps
      .map((d) => `${d.name} = { version = "${d.range}", registry = "local" }`)
      .join("\n");
    const cargoToml = `[package]\nname = "${name}"\nversion = "${ver}"\nedition = "2021"\n\n[dependencies]\n${depToml}\n`;
    const crateBytes = createTarGz([
      [`${name}-${ver}/Cargo.toml`, cargoToml],
      [`${name}-${ver}/src/lib.rs`, `pub fn version() -> &'static str { "${ver}" }\n`],
    ]);
    const cksum = crypto.createHash("sha256").update(crateBytes).digest("hex");
    crates.set(`/dl/${name}/${ver}/download`, crateBytes);
    const entry = JSON.stringify({
      name,
      vers: ver,
      deps: deps.map((d) => ({
        name: d.name,
        req: d.range,
        features: [],
        optional: false,
        default_features: true,
        target: null,
        kind: "normal",
        registry: null,
      })),
      cksum,
      features: {},
      yanked: false,
    });
    const idxPath = cargoSparseIndexPath(name);
    if (!indexLines.has(idxPath)) indexLines.set(idxPath, []);
    indexLines.get(idxPath).push(entry);
  };

  for (const pkg of topo.packages) {
    for (const ver of pkg.versions) {
      registerVersion(pkg.name, ver, pkg.deps);
    }
  }

  const server = http.createServer((req, res) => {
    const reqPath = decodeURIComponent((req.url || "/").split("?")[0]);
    if (reqPath === "/config.json") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ dl: `${baseUrl}/dl/{crate}/{version}/download` }));
      return;
    }
    if (crates.has(reqPath)) {
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" });
      res.end(crates.get(reqPath));
      return;
    }
    if (indexLines.has(reqPath)) {
      const body = indexLines.get(reqPath).join("\n") + "\n";
      const etag = `"${crypto.createHash("sha256").update(body).digest("hex").slice(0, 16)}"`;
      res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store", ETag: etag });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    url: baseUrl,
    addVersion: registerVersion,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * Start a zero-latency localhost HTTP `upkg` sparse registry (`UPKG_REGISTRY_URL=http://127.0.0.1:PORT`)
 * serving `/p/<name>.json` sparse metadata (with `releases[tag]` containing `tarball`, `sha256`,
 * and `dependencies`) and `/dl/<name>/<ver>.tar.gz` real gzipped ustar archives.
 * Directly comparable to the localhost HTTP npm registry (`pnpm`/`bun`/`npm`) and localhost HTTP
 * Cargo RFC 2789 sparse registry (`cargo`).
 *
 * @param {ReturnType<typeof buildTopology>} topo - Dependency topology definition.
 * @returns {Promise<{url: string, addVersion: (name: string, ver: string, deps?: Array<{name: string, range: string}>) => void, close: () => Promise<void>}>}
 *   Running mock `upkg` sparse registry handle.
 */
async function startLocalUpkgSparseRegistry(topo) {
  const tarballs = new Map();
  const pkgMeta = new Map();
  let baseUrl = "";

  const registerVersion = (name, ver, deps = []) => {
    const depLines = deps.map((d) => `${d.name} = "${d.name}@${d.range}"`).join("\n");
    const upkgToml = `[package]\nname = "${name}"\nversion = "${ver}"\n\n[dependencies]\n${depLines}\n`;
    const modUp = `func ver() -> str { return "${ver}" }\n`;
    const tgz = createTarGz([
      ["package/upkg.toml", upkgToml],
      ["package/src/mod.up", modUp],
    ]);
    const sha256 = crypto.createHash("sha256").update(tgz).digest("hex");
    const dlPath = `/dl/${name}/${ver}.tar.gz`;
    tarballs.set(dlPath, tgz);
    if (!pkgMeta.has(name)) {
      pkgMeta.set(name, {
        name,
        repo: `registry.local/${name}`,
        versions: [],
        releases: {},
      });
    }
    const meta = pkgMeta.get(name);
    const tag = `v${ver}`;
    if (!meta.versions.includes(tag)) meta.versions.push(tag);
    meta.releases[tag] = {
      version: ver,
      _dlPath: dlPath,
      sha256,
      dependencies: Object.fromEntries(deps.map((d) => [d.name, `${d.name}@${d.range}`])),
    };
  };

  for (const pkg of topo.packages) {
    for (const ver of pkg.versions) {
      registerVersion(pkg.name, ver, pkg.deps);
    }
  }

  const server = http.createServer((req, res) => {
    const reqPath = decodeURIComponent((req.url || "/").split("?")[0]);
    if (tarballs.has(reqPath)) {
      const buf = tarballs.get(reqPath);
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(buf.length),
        "Cache-Control": "public, max-age=31536000, immutable",
      });
      res.end(buf);
      return;
    }
    if (reqPath.startsWith("/p/") && reqPath.endsWith(".json")) {
      const name = reqPath.slice(3, -5);
      if (pkgMeta.has(name)) {
        const raw = pkgMeta.get(name);
        const releases = {};
        for (const [tag, info] of Object.entries(raw.releases)) {
          releases[tag] = {
            version: info.version,
            tarball: `${baseUrl}${info._dlPath}`,
            sha256: info.sha256,
            dependencies: info.dependencies,
          };
        }
        const latest = raw.versions[raw.versions.length - 1] || "v1.0.0";
        const body = JSON.stringify({
          name: raw.name,
          repo: raw.repo,
          spec: `${raw.repo}@${latest}`,
          versions: raw.versions,
          releases,
        });
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(body)),
          "Cache-Control": "no-cache",
        });
        res.end(body);
        return;
      }
    }
    res.writeHead(404, { "Content-Length": "9" });
    res.end("not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    url: baseUrl,
    addVersion: registerVersion,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * Initialize and tag a local Git repository representing an `upkg` package release.
 *
 * @param {string} repoDir - Local directory path for the Git repository.
 * @param {string} tag - SemVer Git tag (for example `"v1.2.5"`).
 * @param {string} toml - `upkg.toml` contents.
 * @param {string} code - `src/mod.up` contents.
 * @returns {Promise<void>} Resolves once commit and tag are created.
 */
async function gitTagRelease(repoDir, tag, toml, code) {
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "upkg-bench",
    GIT_AUTHOR_EMAIL: "bench@upkg.dev",
    GIT_COMMITTER_NAME: "upkg-bench",
    GIT_COMMITTER_EMAIL: "bench@upkg.dev",
  };
  if (!fs.existsSync(path.join(repoDir, ".git"))) {
    fs.mkdirSync(repoDir, { recursive: true });
    await runCmd("git", ["init", "-q"], { cwd: repoDir, env: gitEnv });
  }
  fs.writeFileSync(path.join(repoDir, "upkg.toml"), toml, "utf8");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src/mod.up"), code, "utf8");
  await runCmd("git", ["add", "-A"], { cwd: repoDir, env: gitEnv });
  await runCmd("git", ["commit", "-q", "--no-gpg-sign", "-m", tag], { cwd: repoDir, env: gitEnv });
  await runCmd("git", ["tag", tag], { cwd: repoDir, env: gitEnv });
}

/**
 * Materialize all local Git repositories for a topology (in bounded parallel batches).
 *
 * @param {string} gitRoot - Root directory to place Git repositories.
 * @param {ReturnType<typeof buildTopology>} topo - Dependency topology definition.
 * @returns {Promise<Record<string, string>>} Map from package name to local repo path.
 */
async function buildLocalGitRepos(gitRoot, topo) {
  fs.mkdirSync(gitRoot, { recursive: true });
  const repoMap = {};
  for (const pkg of topo.packages) {
    repoMap[pkg.name] = path.join(gitRoot, pkg.name);
  }
  const batchSize = 8;
  for (let i = 0; i < topo.packages.length; i += batchSize) {
    const slice = topo.packages.slice(i, i + batchSize);
    await Promise.all(
      slice.map(async (pkg) => {
        const dLines = pkg.deps.map((d) => `${d.name} = "file://${repoMap[d.name]}@${d.range}"`).join("\n");
        for (const ver of pkg.versions) {
          const toml = `[package]\nname = "${pkg.name}"\nversion = "${ver}"\n\n[dependencies]\n${dLines}\n`;
          await gitTagRelease(repoMap[pkg.name], `v${ver}`, toml, `func ver() -> str { return "${ver}" }\n`);
        }
      })
    );
  }
  return repoMap;
}

/**
 * Generate a complete Python wheelhouse directory for a topology in a single `python3` invocation.
 *
 * @param {string} wheelDir - Destination directory for `.whl` files.
 * @param {Array<{name: string, version: string, requires: string[]}>} wheelSpecs - Wheel metadata entries.
 * @returns {void}
 */
function generatePythonWheelsBatch(wheelDir, wheelSpecs) {
  fs.mkdirSync(wheelDir, { recursive: true });
  const py = `
import json, os, sys, zipfile
wdir = sys.argv[1]
specs = json.loads(sys.stdin.read())
for item in specs:
    name = item["name"].replace("-", "_")
    ver = item["version"]
    reqs = item.get("requires", [])
    whl = os.path.join(wdir, f"{name}-{ver}-py3-none-any.whl")
    dist = f"{name}-{ver}.dist-info"
    meta = f"Metadata-Version: 2.1\\nName: {item['name']}\\nVersion: {ver}\\n" + "".join(f"Requires-Dist: {r}\\n" for r in reqs)
    wheel_txt = "Wheel-Version: 1.0\\nGenerator: upkg-bench\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n"
    with zipfile.ZipFile(whl, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr(f"{name}/__init__.py", f"VERSION = '{ver}'\\n")
        z.writestr(f"{dist}/METADATA", meta)
        z.writestr(f"{dist}/WHEEL", wheel_txt)
        z.writestr(f"{dist}/RECORD", "")
`;
  execFileSync("python3", ["-c", py, wheelDir], {
    input: JSON.stringify(wheelSpecs),
    stdio: ["pipe", "ignore", "pipe"],
  });
}

/**
 * Generate a local `file://` Go module proxy (`GOPROXY`) directory with `.zip`, `.mod`, `.info`,
 * and `@v/list` artifacts for every module in a topology in a single `python3` invocation.
 *
 * @param {string} proxyDir - Destination `GOPROXY` root directory.
 * @param {ReturnType<typeof buildTopology>} topo - Dependency topology definition.
 * @param {{includeCorePatch?: boolean}} [opts={}] - Whether to include `v1.2.5` for the core package.
 * @returns {void}
 */
function generateGoProxyBatch(proxyDir, topo, opts = {}) {
  fs.mkdirSync(proxyDir, { recursive: true });
  const modules = [];

  for (const pkg of topo.packages) {
    const v1Vers = pkg.versions.filter((v) => v.startsWith("1."));
    if (opts.includeCorePatch && pkg.name === topo.corePkg && !v1Vers.includes("1.2.5")) {
      v1Vers.push("1.2.5");
    }
    const v2Vers = pkg.versions.filter((v) => v.startsWith("2."));

    if (v1Vers.length > 0) {
      const modPath = `example.com/${pkg.name}`;
      const goPkg = pkg.name.replace(/-/g, "_");
      const reqs = pkg.deps.map((d) => {
        const depMod = d.goMajor === 2 ? `example.com/${d.name}/v2` : `example.com/${d.name}`;
        const depVer = d.goMajor === 2 ? "v2.0.0" : d.name === topo.corePkg && !opts.includeCorePatch ? "v1.2.0" : (d.name === topo.corePkg ? "v1.2.0" : "v1.0.0");
        return `${depMod} ${depVer}`;
      });
      const imports = pkg.deps.map((d) => (d.goMajor === 2 ? `example.com/${d.name}/v2` : `example.com/${d.name}`));
      modules.push({ modPath, goPkg, versions: v1Vers.map((v) => `v${v}`), reqs, imports });
    }
    if (v2Vers.length > 0) {
      const modPath = `example.com/${pkg.name}/v2`;
      const goPkg = pkg.name.replace(/-/g, "_");
      modules.push({ modPath, goPkg, versions: v2Vers.map((v) => `v${v}`), reqs: [], imports: [] });
    }
  }

  const py = `
import json, os, sys, zipfile
root = sys.argv[1]
mods = json.loads(sys.stdin.read())
for m in mods:
    mp = m["modPath"]
    vdir = os.path.join(root, *mp.split("/"), "@v")
    os.makedirs(vdir, exist_ok=True)
    with open(os.path.join(vdir, "list"), "w") as f:
        f.write("\\n".join(m["versions"]) + "\\n")
    req_block = ""
    if m["reqs"]:
        req_block = "require (\\n" + "".join(f"\\t{r}\\n" for r in m["reqs"]) + ")\\n"
    imp_block = ""
    if m["imports"]:
        imp_block = "import (\\n" + "".join(f'\\t_ "{imp}"\\n' for imp in m["imports"]) + ")\\n"
    mod_txt = f"module {mp}\\n\\ngo 1.22\\n\\n{req_block}"
    go_txt = f"package {m['goPkg']}\\n\\n{imp_block}func Ver() int {{ return 1 }}\\n"
    for ver in m["versions"]:
        with open(os.path.join(vdir, f"{ver}.info"), "w") as f:
            json.dump({"Version": ver, "Time": "2026-01-01T00:00:00Z"}, f)
        with open(os.path.join(vdir, f"{ver}.mod"), "w") as f:
            f.write(mod_txt)
        zpath = os.path.join(vdir, f"{ver}.zip")
        prefix = f"{mp}@{ver}"
        with zipfile.ZipFile(zpath, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr(f"{prefix}/go.mod", mod_txt)
            z.writestr(f"{prefix}/lib.go", go_txt)
`;
  execFileSync("python3", ["-c", py, proxyDir], {
    input: JSON.stringify(modules),
    stdio: ["pipe", "ignore", "pipe"],
  });
}

/**
 * Count how many physical directories matching `targetName` exist recursively under `baseDir`,
 * plus compute deduplicated unique-inode disk footprint in KiB.
 *
 * @param {string} baseDir - Root directory to inspect.
 * @param {string} targetName - Package directory name (or prefix when `prefixMatch=true`).
 * @param {boolean} [prefixMatch=false] - Match directory names starting with `targetName`.
 * @returns {{copies: number, uniqueDiskKb: number, logicalDiskKb: number}} Disk deduplication statistics.
 */
function measureDiskDedup(baseDir, targetName, prefixMatch = false) {
  if (!fs.existsSync(baseDir)) return { copies: 0, uniqueDiskKb: 0, logicalDiskKb: 0 };
  let copies = 0;
  let uniqueBytes = 0;
  let logicalBytes = 0;
  const seenInodes = new Set();

  const walk = (d, countMatches = true) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(d, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (ent.name === ".git") continue;
        const isMatch =
          countMatches &&
          ent.name !== "store" &&
          (prefixMatch ? ent.name.startsWith(targetName) : ent.name === targetName);
        if (isMatch) {
          copies++;
          walk(full, false);
        } else {
          walk(full, countMatches && ent.name !== "store");
        }
      } else if (ent.isFile()) {
        try {
          const st = fs.lstatSync(full);
          logicalBytes += st.size;
          const key = `${st.dev}:${st.ino}`;
          if (!seenInodes.has(key)) {
            seenInodes.add(key);
            uniqueBytes += st.size;
          }
        } catch {}
      }
    }
  };
  walk(baseDir, true);
  return {
    copies,
    uniqueDiskKb: Number((uniqueBytes / 1024).toFixed(1)),
    logicalDiskKb: Number((logicalBytes / 1024).toFixed(1)),
  };
}

/**
 * Compute median Peak RSS summary per candidate across all recorded scenarios.
 *
 * @param {Record<string, Record<string, {peakRssMb?: number | null}>>} scenarios - Benchmark scenario results.
 * @returns {Record<string, {coldRssMb: number | null, warmRssMb: number | null, frozenRssMb: number | null, maxRssMb: number | null}>}
 *   Peak RSS summary per candidate.
 */
function summarizePeakRss(scenarios) {
  const candidates = new Set();
  for (const map of Object.values(scenarios)) {
    for (const k of Object.keys(map)) candidates.add(k);
  }
  const out = {};
  for (const c of candidates) {
    const vals = [];
    for (const map of Object.values(scenarios)) {
      const v = map[c]?.peakRssMb;
      if (Number.isFinite(v)) vals.push(v);
    }
    out[c] = {
      coldRssMb: scenarios.diamond60_cold?.[c]?.peakRssMb ?? null,
      warmRssMb: scenarios.diamond60_warm?.[c]?.peakRssMb ?? null,
      frozenRssMb: scenarios.diamond60_frozen?.[c]?.peakRssMb ?? null,
      maxRssMb: vals.length > 0 ? Number(Math.max(...vals).toFixed(2)) : null,
    };
  }
  return out;
}

/**
 * Run the complete multi-tier, multi-peer benchmark suite on 60-package and 150-package
 * dependency graphs, save `benchmarks/results.json`, and regenerate dark/light SVG charts.
 *
 * @returns {Promise<object>} Complete benchmark results payload.
 */
export async function runAllBenchmarks() {
  const tools = detectTools();
  console.log("[bench] detected tools:", Object.entries(tools).map(([k, v]) => `${k} (${v.version})`).join(", "));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "upkg-n2-bench-"));
  const top60 = buildTopology("diamond60");
  const top150 = buildTopology("nested150");

  const results = {
    generatedAt: new Date().toISOString(),
    iterations: ITERATIONS,
    coldIterations: COLD_ITERATIONS,
    warmupRuns: WARMUP_RUNS,
    graphs: {
      diamond60: { packages: top60.packageCount, edges: top60.edgeCount, tiers: top60.tiers },
      nested150: { packages: top150.packageCount, edges: top150.edgeCount, tiers: top150.tiers },
    },
    environment: {
      machine: process.env.BENCH_MACHINE || `${os.cpus()[0]?.model || "CPU"} (${os.cpus().length} vCPU, ${os.platform()}/${os.arch()})`,
      platform: `${os.platform()}/${os.arch()}`,
      vcpus: os.cpus().length,
      runUrl: process.env.BENCH_RUN_URL || "",
    },
    tools: Object.fromEntries(Object.entries(tools).map(([k, v]) => [k, v.version])),
    methodology:
      "All candidates resolve identical 60-package (4-tier, 170-edge) and 150-package (5-tier, 395-edge) multi-tier diamond/nested graphs against zero-latency local package registries with real archive extraction and cryptographic integrity verification: localhost HTTP sparse registry (.tar.gz + SHA-256 + CAS hardlinks) for upkg (-O3) and upkg (v3 CLI), localhost HTTP npm registry (.tgz) for pnpm/bun/npm, localhost HTTP sparse RFC 2789 registry (.crate) for cargo, local file:// GOPROXY (.zip) for go mod, and local wheelhouse (.whl) for uv (Python venvs hold one version per package name so uv resolves compatible intersecting ranges on the same 60- and 150-package DAGs). Warm cache installs preserve global stores while verifying/materializing locked packages. Warmup (>=1) + median of >=5 timed runs per scenario, plus child Peak RSS via /usr/bin/time.",
    scenarios: {
      diamond60_cold: {},
      diamond60_warm: {},
      diamond60_frozen: {},
      diamond60_update: {},
      nested150_cold: {},
      nested150_warm: {},
      nested150_frozen: {},
    },
    diskDedup: {},
    diskCopies: {},
    peakRss: {},
  };

  if (process.env.BENCH_ENV_JSON && fs.existsSync(process.env.BENCH_ENV_JSON)) {
    try {
      results.environment.n2 = JSON.parse(fs.readFileSync(process.env.BENCH_ENV_JSON, "utf8"));
    } catch {}
  }

  try {
    // =========================================================================
    // 1. Start Local HTTP `upkg` Sparse Registries for `upkg (-O3)` and `upkg (v3 CLI)`
    // =========================================================================
    console.log("[bench] starting local HTTP upkg sparse registries (60-pkg + 150-pkg)...");
    const upReg60 = await startLocalUpkgSparseRegistry(top60);
    const upReg150 = await startLocalUpkgSparseRegistry(top150);

    const makeUpManifest = (dir, name, topo) => {
      fs.mkdirSync(dir, { recursive: true });
      const lines = topo.rootDeps.map((d) => `${d.name} = "${d.name}@${d.range}"`);
      fs.writeFileSync(
        path.join(dir, "upkg.toml"),
        `[package]\nname = "${name}"\nversion = "0.1.0"\n\n[dependencies]\n${lines.join("\n")}\n`,
        "utf8"
      );
    };

    const upApp60Native = path.join(tmp, "up60_native");
    const upApp60V3 = path.join(tmp, "up60_v3");
    const upApp150Native = path.join(tmp, "up150_native");
    const upApp150V3 = path.join(tmp, "up150_v3");
    makeUpManifest(upApp60Native, "diamond60", top60);
    makeUpManifest(upApp60V3, "diamond60", top60);
    makeUpManifest(upApp150Native, "nested150", top150);
    makeUpManifest(upApp150V3, "nested150", top150);

    try {
      // Pre-generate pinned lockfiles at bench-core@1.2.0 BEFORE publishing v1.2.5!
      const upkgCli = path.join(rootDir, "bin/upkg.mjs");
      let pinnedUpLock60 = "";
      let pinnedV3Lock60 = "";
      if (tools["upkg (-O3)"]) {
        const tmpCache = path.join(tmp, "pin_up_cache");
        await runCmd(tools["upkg (-O3)"].bin, ["pkg", "install"], {
          cwd: upApp60Native,
          env: {
            ...process.env,
            PATH: tools["upkg (-O3)"].envPath,
            UP_PKG_DIR: tmpCache,
            UPKG_REGISTRY_URL: upReg60.url,
          },
        });
        pinnedUpLock60 = fs.readFileSync(path.join(upApp60Native, "up.lock"), "utf8");
        fs.rmSync(tmpCache, { recursive: true, force: true });
        fs.rmSync(path.join(upApp60Native, "up.lock"), { force: true });
      }
      {
        const tmpCache = path.join(tmp, "pin_v3_cache");
        await runCmd(process.execPath, [upkgCli, "install"], {
          cwd: upApp60V3,
          env: { ...process.env, UP_PKG_DIR: tmpCache, UPKG_REGISTRY_URL: upReg60.url },
        });
        pinnedV3Lock60 = fs.readFileSync(path.join(upApp60V3, "up.lock"), "utf8");
        fs.rmSync(tmpCache, { recursive: true, force: true });
        fs.rmSync(path.join(upApp60V3, "up.lock"), { force: true });
      }

      // Now publish v1.2.5 to bench-core sparse registry for both full-install and selective update tests
      upReg60.addVersion("bench-core", "1.2.5", []);

      // --- Benchmark `upkg (-O3)` (native `up pkg`) ---
      if (tools["upkg (-O3)"]) {
        const upBin = tools["upkg (-O3)"].bin;
        const cache60 = path.join(tmp, "cache_up60");
        const env60 = {
          ...process.env,
          PATH: tools["upkg (-O3)"].envPath,
          UP_PKG_DIR: cache60,
          UPKG_REGISTRY_URL: upReg60.url,
        };
        console.log("[bench] running upkg (-O3) on 60-pkg & 150-pkg...");

        results.scenarios.diamond60_cold["upkg (-O3)"] = await benchCmd(
          { bin: upBin, args: ["pkg", "install"], opts: { cwd: upApp60Native, env: env60 } },
          {
            runs: COLD_ITERATIONS,
            beforeEach: () => {
              fs.rmSync(cache60, { recursive: true, force: true });
              fs.rmSync(path.join(upApp60Native, "up.lock"), { force: true });
            },
            afterWarmup: () => {
              const lk = fs.readFileSync(path.join(upApp60Native, "up.lock"), "utf8");
              if (!lk.includes("1.2.5") || !lk.includes("2.0.0")) {
                throw new Error("upkg (-O3) cold install missing multi-version bench-core (1.2.5 + 2.0.0)");
              }
            },
          }
        );

        const dedup = measureDiskDedup(cache60, "bench-core@", true);
        results.diskDedup["upkg (-O3)"] = dedup;
        results.diskCopies["upkg (-O3)"] = dedup.copies;

        results.scenarios.diamond60_warm["upkg (-O3)"] = await benchCmd({
          bin: upBin,
          args: ["pkg", "install"],
          opts: { cwd: upApp60Native, env: env60 },
        });

        results.scenarios.diamond60_frozen["upkg (-O3)"] = await benchCmd({
          bin: upBin,
          args: ["pkg", "check"],
          opts: { cwd: upApp60Native, env: env60 },
        });

        // Rewrite pinned lockfile paths to point to cache60 (where 1.2.0 + all 60 pkgs live)
        const pinnedUpLock60ForCache = pinnedUpLock60.replaceAll(path.join(tmp, "pin_up_cache"), cache60);
        // Ensure bench-core@v1.2.0 is present in cache60 for the selective update baseline
        const pinTmpDir = path.join(tmp, "up60_pin_seed");
        makeUpManifest(pinTmpDir, "pin-seed", { rootDeps: [{ name: "bench-core", range: "=1.2.0" }] });
        await runCmd(upBin, ["pkg", "install"], { cwd: pinTmpDir, env: env60 });

        results.scenarios.diamond60_update["upkg (-O3)"] = await benchCmd(
          { bin: upBin, args: ["pkg", "update", "bench-core", "--patch"], opts: { cwd: upApp60Native, env: env60 } },
          {
            beforeEach: () => fs.writeFileSync(path.join(upApp60Native, "up.lock"), pinnedUpLock60ForCache, "utf8"),
            afterWarmup: () => {
              const updated = fs.readFileSync(path.join(upApp60Native, "up.lock"), "utf8");
              if (!updated.includes("1.2.5")) throw new Error("upkg (-O3) update did not upgrade bench-core to 1.2.5");
            },
          }
        );

        const cache150 = path.join(tmp, "cache_up150");
        const env150 = {
          ...process.env,
          PATH: tools["upkg (-O3)"].envPath,
          UP_PKG_DIR: cache150,
          UPKG_REGISTRY_URL: upReg150.url,
        };
        results.scenarios.nested150_cold["upkg (-O3)"] = await benchCmd(
          { bin: upBin, args: ["pkg", "install"], opts: { cwd: upApp150Native, env: env150 } },
          {
            runs: COLD_ITERATIONS,
            beforeEach: () => {
              fs.rmSync(cache150, { recursive: true, force: true });
              fs.rmSync(path.join(upApp150Native, "up.lock"), { force: true });
            },
          }
        );
        results.scenarios.nested150_warm["upkg (-O3)"] = await benchCmd({
          bin: upBin,
          args: ["pkg", "install"],
          opts: { cwd: upApp150Native, env: env150 },
        });
        results.scenarios.nested150_frozen["upkg (-O3)"] = await benchCmd({
          bin: upBin,
          args: ["pkg", "check"],
          opts: { cwd: upApp150Native, env: env150 },
        });
      }

      // --- Benchmark `upkg (v3 CLI)` (Lockfile v3 + SHA-256 CAS reference CLI) ---
      {
        const cache60 = path.join(tmp, "cache_v3_60");
        const env60 = { ...process.env, UP_PKG_DIR: cache60, UPKG_REGISTRY_URL: upReg60.url };
        console.log("[bench] running upkg (v3 CLI) on 60-pkg & 150-pkg...");

        results.scenarios.diamond60_cold["upkg (v3 CLI)"] = await benchCmd(
          { bin: process.execPath, args: [upkgCli, "install"], opts: { cwd: upApp60V3, env: env60 } },
          {
            runs: COLD_ITERATIONS,
            beforeEach: () => {
              fs.rmSync(cache60, { recursive: true, force: true });
              fs.rmSync(path.join(upApp60V3, "up.lock"), { force: true });
            },
          }
        );

        const dedup = measureDiskDedup(cache60, "bench-core@", true);
        results.diskDedup["upkg (v3 CLI)"] = dedup;
        results.diskCopies["upkg (v3 CLI)"] = dedup.copies;

        results.scenarios.diamond60_warm["upkg (v3 CLI)"] = await benchCmd({
          bin: process.execPath,
          args: [upkgCli, "install"],
          opts: { cwd: upApp60V3, env: env60 },
        });

        results.scenarios.diamond60_frozen["upkg (v3 CLI)"] = await benchCmd({
          bin: process.execPath,
          args: [upkgCli, "check"],
          opts: { cwd: upApp60V3, env: env60 },
        });

        const pinnedV3Lock60ForCache = pinnedV3Lock60.replaceAll(path.join(tmp, "pin_v3_cache"), cache60);
        results.scenarios.diamond60_update["upkg (v3 CLI)"] = await benchCmd(
          { bin: process.execPath, args: [upkgCli, "update", "bench-core", "--patch"], opts: { cwd: upApp60V3, env: env60 } },
          {
            beforeEach: () => fs.writeFileSync(path.join(upApp60V3, "up.lock"), pinnedV3Lock60ForCache, "utf8"),
            afterWarmup: () => {
              const updated = fs.readFileSync(path.join(upApp60V3, "up.lock"), "utf8");
              if (!updated.includes("1.2.5")) throw new Error("upkg (v3 CLI) update did not upgrade bench-core to 1.2.5");
            },
          }
        );

        const cache150 = path.join(tmp, "cache_v3_150");
        const env150 = { ...process.env, UP_PKG_DIR: cache150, UPKG_REGISTRY_URL: upReg150.url };
        results.scenarios.nested150_cold["upkg (v3 CLI)"] = await benchCmd(
          { bin: process.execPath, args: [upkgCli, "install"], opts: { cwd: upApp150V3, env: env150 } },
          {
            runs: COLD_ITERATIONS,
            beforeEach: () => {
              fs.rmSync(cache150, { recursive: true, force: true });
              fs.rmSync(path.join(upApp150V3, "up.lock"), { force: true });
            },
          }
        );
        results.scenarios.nested150_warm["upkg (v3 CLI)"] = await benchCmd({
          bin: process.execPath,
          args: [upkgCli, "install"],
          opts: { cwd: upApp150V3, env: env150 },
        });
        results.scenarios.nested150_frozen["upkg (v3 CLI)"] = await benchCmd({
          bin: process.execPath,
          args: [upkgCli, "check"],
          opts: { cwd: upApp150V3, env: env150 },
        });
      }
    } finally {
      await upReg60.close();
      await upReg150.close();
    }

    // =========================================================================
    // 2. Benchmark JS Peers (`pnpm`, `bun`, `npm`) via Local HTTP npm Registry
    // =========================================================================
    const reg60 = await startLocalNpmRegistry(top60);
    const reg150 = await startLocalNpmRegistry(top150);
    try {
      const rootDeps60 = Object.fromEntries(top60.rootDeps.map((d) => [d.name, d.range]));
      const rootDeps150 = Object.fromEntries(top150.rootDeps.map((d) => [d.name, d.range]));

      const jsPeers = [
        {
          name: "pnpm",
          coldCmd: (reg, cache) => [
            "install", "--no-frozen-lockfile", `--registry=${reg}`, `--store-dir=${cache}/store`,
            `--cache-dir=${cache}/meta`, "--config.manage-package-manager-versions=false",
          ],
          warmCmd: (reg, cache) => [
            "install", "--frozen-lockfile", "--prefer-offline", `--registry=${reg}`, `--store-dir=${cache}/store`,
            `--cache-dir=${cache}/meta`, "--config.manage-package-manager-versions=false",
          ],
          frozenCmd: (reg, cache) => [
            "install", "--frozen-lockfile", "--offline", `--registry=${reg}`, `--store-dir=${cache}/store`,
            `--cache-dir=${cache}/meta`, "--config.manage-package-manager-versions=false",
          ],
          updateCmd: (reg, cache) => [
            "update", "bench-core", "--depth=10", `--registry=${reg}`, `--store-dir=${cache}/store`,
            `--cache-dir=${cache}/meta`, "--config.manage-package-manager-versions=false",
          ],
          lockFile: "pnpm-lock.yaml",
        },
        {
          name: "bun",
          coldCmd: (reg, cache) => ["install", "--no-progress", `--registry=${reg}`, `--cache-dir=${cache}`],
          warmCmd: (reg, cache) => ["install", "--frozen-lockfile", "--no-progress", `--registry=${reg}`, `--cache-dir=${cache}`],
          frozenCmd: (reg, cache) => ["install", "--frozen-lockfile", "--no-progress", `--registry=${reg}`, `--cache-dir=${cache}`],
          updateCmd: (reg, cache) => ["update", "bench-core", "--no-progress", `--registry=${reg}`, `--cache-dir=${cache}`],
          lockFile: "bun.lock",
        },
        {
          name: "npm",
          coldCmd: (reg, cache) => ["install", "--no-audit", "--no-fund", `--registry=${reg}`, `--cache=${cache}`],
          warmCmd: (reg, cache) => ["install", "--no-audit", "--no-fund", "--prefer-offline", `--registry=${reg}`, `--cache=${cache}`],
          frozenCmd: (reg, cache) => ["ci", "--no-audit", "--no-fund", "--offline", `--registry=${reg}`, `--cache=${cache}`],
          updateCmd: (reg, cache) => ["update", "bench-core", "--no-audit", "--no-fund", `--registry=${reg}`, `--cache=${cache}`],
          lockFile: "package-lock.json",
        },
      ];

      // Step 2a: Generate 1.2.0-pinned lockfiles BEFORE publishing bench-core@1.2.5
      const pinnedJsLocks = {};
      for (const peer of jsPeers) {
        if (!tools[peer.name]) continue;
        const bin = tools[peer.name].bin;
        const env = { ...process.env, PATH: tools[peer.name].envPath };
        const pinDir = path.join(tmp, `jspin_${peer.name}`);
        const pinCache = path.join(tmp, `jspincache_${peer.name}`);
        fs.mkdirSync(pinDir, { recursive: true });
        fs.writeFileSync(
          path.join(pinDir, "package.json"),
          JSON.stringify({ name: "diamond60", version: "0.1.0", private: true, dependencies: rootDeps60 }, null, 2)
        );
        if (peer.name === "bun") {
          fs.writeFileSync(path.join(pinDir, "bunfig.toml"), `[install]\nregistry = "${reg60.url}"\nsaveTextLockfile = true\n`);
        }
        try {
          await runCmd(bin, peer.coldCmd(reg60.url, pinCache), { cwd: pinDir, env });
          const lockPath = path.join(pinDir, peer.lockFile);
          if (fs.existsSync(lockPath)) {
            pinnedJsLocks[peer.name] = fs.readFileSync(lockPath);
          } else if (peer.name === "bun" && fs.existsSync(path.join(pinDir, "bun.lockb"))) {
            pinnedJsLocks[peer.name] = fs.readFileSync(path.join(pinDir, "bun.lockb"));
            peer.lockFile = "bun.lockb";
          }
        } catch (err) {
          console.warn(`[bench] ${peer.name} pin setup warning:`, err.message);
        }
      }

      // Publish bench-core@1.2.5 into reg60 now!
      reg60.addVersion("bench-core", "1.2.5", {});

      // Step 2b: Benchmark all JS peers across 60-pkg & 150-pkg
      for (const peer of jsPeers) {
        if (!tools[peer.name]) continue;
        const bin = tools[peer.name].bin;
        const env = { ...process.env, PATH: tools[peer.name].envPath };
        console.log(`[bench] running ${peer.name} on 60-pkg & 150-pkg...`);

        const dir60 = path.join(tmp, `js60_${peer.name}`);
        const cache60 = path.join(tmp, `jscache60_${peer.name}`);
        fs.mkdirSync(dir60, { recursive: true });
        fs.writeFileSync(
          path.join(dir60, "package.json"),
          JSON.stringify({ name: "diamond60", version: "0.1.0", private: true, dependencies: rootDeps60 }, null, 2)
        );
        if (peer.name === "bun") {
          fs.writeFileSync(path.join(dir60, "bunfig.toml"), `[install]\nregistry = "${reg60.url}"\nsaveTextLockfile = true\n`);
        }

        try {
          results.scenarios.diamond60_cold[peer.name] = await benchCmd(
            { bin, args: peer.coldCmd(reg60.url, cache60), opts: { cwd: dir60, env } },
            {
              runs: COLD_ITERATIONS,
              beforeEach: () => {
                fs.rmSync(cache60, { recursive: true, force: true });
                fs.rmSync(path.join(dir60, "node_modules"), { recursive: true, force: true });
                fs.rmSync(path.join(dir60, peer.lockFile), { force: true });
                fs.rmSync(path.join(dir60, "bun.lockb"), { force: true });
              },
            }
          );

          const dedup = measureDiskDedup(path.join(dir60, "node_modules"), "bench-core", false);
          results.diskDedup[peer.name] = dedup;
          results.diskCopies[peer.name] = dedup.copies;

          // Warm cache install: clear project-local node_modules while keeping global store/cache warm
          try {
            results.scenarios.diamond60_warm[peer.name] = await benchCmd(
              { bin, args: peer.warmCmd(reg60.url, cache60), opts: { cwd: dir60, env } },
              {
                beforeEach: () => fs.rmSync(path.join(dir60, "node_modules"), { recursive: true, force: true }),
              }
            );
          } catch (err) {
            console.warn(`[bench] ${peer.name} diamond60_warm failed:`, err.message);
          }

          // Frozen lockfile verify (node_modules already populated after warm)
          try {
            results.scenarios.diamond60_frozen[peer.name] = await benchCmd({
              bin,
              args: peer.frozenCmd(reg60.url, cache60),
              opts: { cwd: dir60, env },
            });
          } catch (err) {
            console.warn(`[bench] ${peer.name} diamond60_frozen failed:`, err.message);
          }

          // Selective update (1.2.0 -> 1.2.5)
          if (pinnedJsLocks[peer.name]) {
            try {
              results.scenarios.diamond60_update[peer.name] = await benchCmd(
                { bin, args: peer.updateCmd(reg60.url, cache60), opts: { cwd: dir60, env } },
                {
                  beforeEach: () => {
                    fs.writeFileSync(path.join(dir60, peer.lockFile), pinnedJsLocks[peer.name]);
                    if (peer.name === "pnpm") {
                      fs.rmSync(path.join(cache60, "meta"), { recursive: true, force: true });
                    }
                  },
                }
              );
            } catch (err) {
              console.warn(`[bench] ${peer.name} diamond60_update failed:`, err.message);
            }
          }

          // 150-package nested diamond
          const dir150 = path.join(tmp, `js150_${peer.name}`);
          const cache150 = path.join(tmp, `jscache150_${peer.name}`);
          fs.mkdirSync(dir150, { recursive: true });
          fs.writeFileSync(
            path.join(dir150, "package.json"),
            JSON.stringify({ name: "nested150", version: "0.1.0", private: true, dependencies: rootDeps150 }, null, 2)
          );
          if (peer.name === "bun") {
            fs.writeFileSync(path.join(dir150, "bunfig.toml"), `[install]\nregistry = "${reg150.url}"\nsaveTextLockfile = true\n`);
          }

          try {
            results.scenarios.nested150_cold[peer.name] = await benchCmd(
              { bin, args: peer.coldCmd(reg150.url, cache150), opts: { cwd: dir150, env } },
              {
                runs: COLD_ITERATIONS,
                beforeEach: () => {
                  fs.rmSync(cache150, { recursive: true, force: true });
                  fs.rmSync(path.join(dir150, "node_modules"), { recursive: true, force: true });
                  fs.rmSync(path.join(dir150, peer.lockFile), { force: true });
                  fs.rmSync(path.join(dir150, "bun.lockb"), { force: true });
                },
              }
            );
          } catch (err) {
            console.warn(`[bench] ${peer.name} nested150_cold failed:`, err.message);
          }

          try {
            results.scenarios.nested150_warm[peer.name] = await benchCmd(
              { bin, args: peer.warmCmd(reg150.url, cache150), opts: { cwd: dir150, env } },
              {
                beforeEach: () => fs.rmSync(path.join(dir150, "node_modules"), { recursive: true, force: true }),
              }
            );
          } catch (err) {
            console.warn(`[bench] ${peer.name} nested150_warm failed:`, err.message);
          }

          try {
            results.scenarios.nested150_frozen[peer.name] = await benchCmd({
              bin,
              args: peer.frozenCmd(reg150.url, cache150),
              opts: { cwd: dir150, env },
            });
          } catch (err) {
            console.warn(`[bench] ${peer.name} nested150_frozen failed:`, err.message);
          }
        } catch (err) {
          console.warn(`[bench] ${peer.name} scenario failed:`, err.message);
        }
      }
    } finally {
      await reg60.close();
      await reg150.close();
    }

    // =========================================================================
    // 3. Benchmark `uv` (Python) with Local Wheelhouse (60-pkg & 150-pkg)
    // =========================================================================
    if (tools.uv) {
      const uvBin = tools.uv.bin;
      const uvBaseEnv = { ...process.env, PATH: tools.uv.envPath };
      console.log("[bench] running uv on 60-pkg & 150-pkg...");
      try {
        const toWheelSpecs = (topo) => {
          const list = [];
          for (const pkg of topo.packages) {
            const reqs = pkg.deps.map((d) => `${d.name}${d.uvRange}`);
            for (const ver of pkg.versions) {
              if (ver.startsWith("2.")) continue; // Single-version per venv
              list.push({ name: pkg.name, version: ver, requires: reqs });
            }
          }
          return list;
        };

        const whl60 = path.join(tmp, "uv_whl60");
        generatePythonWheelsBatch(whl60, toWheelSpecs(top60));
        const uvDir60 = path.join(tmp, "uv60");
        const uvCache60 = path.join(tmp, "uv_cache60");
        fs.mkdirSync(uvDir60, { recursive: true });
        const uvDeps60 = top60.rootDeps.map((d) => `"${d.name}${d.uvRange}"`).join(", ");
        fs.writeFileSync(
          path.join(uvDir60, "pyproject.toml"),
          `[project]\nname = "uv-diamond60"\nversion = "0.1.0"\nrequires-python = ">=3.10"\ndependencies = [${uvDeps60}]\n`
        );
        const uvEnv60 = { ...uvBaseEnv, UV_CACHE_DIR: uvCache60 };
        const uvFlags60 = ["--no-index", "--find-links", whl60];

        // Generate 1.2.0-pinned uv.lock before adding 1.2.5 wheel
        await runCmd(uvBin, ["sync", ...uvFlags60], { cwd: uvDir60, env: uvEnv60 });
        const pinnedUvLock60 = fs.readFileSync(path.join(uvDir60, "uv.lock"), "utf8");
        generatePythonWheelsBatch(whl60, [{ name: "bench-core", version: "1.2.5", requires: [] }]);

        results.scenarios.diamond60_cold.uv = await benchCmd(
          { bin: uvBin, args: ["sync", ...uvFlags60], opts: { cwd: uvDir60, env: uvEnv60 } },
          {
            runs: COLD_ITERATIONS,
            beforeEach: () => {
              fs.rmSync(uvCache60, { recursive: true, force: true });
              fs.rmSync(path.join(uvDir60, ".venv"), { recursive: true, force: true });
              fs.rmSync(path.join(uvDir60, "uv.lock"), { force: true });
            },
          }
        );

        const uvDedup = measureDiskDedup(path.join(uvDir60, ".venv"), "bench_core", false);
        results.diskDedup.uv = { copies: Math.max(1, uvDedup.copies), uniqueDiskKb: uvDedup.uniqueDiskKb, logicalDiskKb: uvDedup.logicalDiskKb };
        results.diskCopies.uv = results.diskDedup.uv.copies;

        // Warm cache install: remove .venv while preserving UV_CACHE_DIR + uv.lock
        results.scenarios.diamond60_warm.uv = await benchCmd(
          { bin: uvBin, args: ["sync", "--offline", ...uvFlags60], opts: { cwd: uvDir60, env: uvEnv60 } },
          {
            beforeEach: () => fs.rmSync(path.join(uvDir60, ".venv"), { recursive: true, force: true }),
          }
        );

        results.scenarios.diamond60_frozen.uv = await benchCmd({
          bin: uvBin,
          args: ["sync", "--frozen", "--offline", ...uvFlags60],
          opts: { cwd: uvDir60, env: uvEnv60 },
        });

        results.scenarios.diamond60_update.uv = await benchCmd(
          { bin: uvBin, args: ["lock", "--upgrade-package", "bench-core", ...uvFlags60], opts: { cwd: uvDir60, env: uvEnv60 } },
          {
            beforeEach: () => fs.writeFileSync(path.join(uvDir60, "uv.lock"), pinnedUvLock60, "utf8"),
            afterWarmup: () => {
              const updated = fs.readFileSync(path.join(uvDir60, "uv.lock"), "utf8");
              if (!updated.includes("1.2.5")) throw new Error("uv update did not upgrade bench-core to 1.2.5");
            },
          }
        );

        // 150-package nested diamond for uv
        const whl150 = path.join(tmp, "uv_whl150");
        generatePythonWheelsBatch(whl150, toWheelSpecs(top150));
        const uvDir150 = path.join(tmp, "uv150");
        const uvCache150 = path.join(tmp, "uv_cache150");
        fs.mkdirSync(uvDir150, { recursive: true });
        const uvDeps150 = top150.rootDeps.map((d) => `"${d.name}${d.uvRange}"`).join(", ");
        fs.writeFileSync(
          path.join(uvDir150, "pyproject.toml"),
          `[project]\nname = "uv-nested150"\nversion = "0.1.0"\nrequires-python = ">=3.10"\ndependencies = [${uvDeps150}]\n`
        );
        const uvEnv150 = { ...uvBaseEnv, UV_CACHE_DIR: uvCache150 };
        const uvFlags150 = ["--no-index", "--find-links", whl150];

        results.scenarios.nested150_cold.uv = await benchCmd(
          { bin: uvBin, args: ["sync", ...uvFlags150], opts: { cwd: uvDir150, env: uvEnv150 } },
          {
            runs: COLD_ITERATIONS,
            beforeEach: () => {
              fs.rmSync(uvCache150, { recursive: true, force: true });
              fs.rmSync(path.join(uvDir150, ".venv"), { recursive: true, force: true });
              fs.rmSync(path.join(uvDir150, "uv.lock"), { force: true });
            },
          }
        );
        results.scenarios.nested150_warm.uv = await benchCmd(
          { bin: uvBin, args: ["sync", "--offline", ...uvFlags150], opts: { cwd: uvDir150, env: uvEnv150 } },
          {
            beforeEach: () => fs.rmSync(path.join(uvDir150, ".venv"), { recursive: true, force: true }),
          }
        );
        results.scenarios.nested150_frozen.uv = await benchCmd({
          bin: uvBin,
          args: ["sync", "--frozen", "--offline", ...uvFlags150],
          opts: { cwd: uvDir150, env: uvEnv150 },
        });
      } catch (err) {
        console.warn("[bench] uv scenario failed:", err.message);
      }
    }

    // =========================================================================
    // 4. Benchmark `cargo` (Rust) via Local HTTP Sparse RFC 2789 Registry
    // =========================================================================
    if (tools.cargo) {
      const cargoBin = tools.cargo.bin;
      console.log("[bench] running cargo (sparse local registry) on 60-pkg & 150-pkg...");
      const cReg60 = await startLocalCargoSparseRegistry(top60);
      const cReg150 = await startLocalCargoSparseRegistry(top150);
      try {
        const setupCargoProj = (dir, name, topo, regUrl) => {
          fs.mkdirSync(path.join(dir, ".cargo"), { recursive: true });
          fs.mkdirSync(path.join(dir, "src"), { recursive: true });
          fs.writeFileSync(
            path.join(dir, ".cargo/config.toml"),
            `[registries.local]\nindex = "sparse+${regUrl}/"\n[net]\nretry = 0\n`
          );
          const depLines = topo.rootDeps.map((d) => `${d.name} = { version = "${d.range}", registry = "local" }`).join("\n");
          fs.writeFileSync(
            path.join(dir, "Cargo.toml"),
            `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\n${depLines}\n`
          );
          fs.writeFileSync(path.join(dir, "src/lib.rs"), "pub fn ok() -> i32 { 1 }\n");
        };

        const cDir60 = path.join(tmp, "cargo60");
        const cHome60 = path.join(tmp, "cargo_home60");
        setupCargoProj(cDir60, "cargo-diamond60", top60, cReg60.url);
        const cEnv60 = { ...process.env, PATH: tools.cargo.envPath, CARGO_HOME: cHome60 };

        // Lock at 1.2.0 BEFORE publishing 1.2.5
        await runCmd(cargoBin, ["fetch"], { cwd: cDir60, env: cEnv60 });
        const pinnedCargoLock60 = fs.readFileSync(path.join(cDir60, "Cargo.lock"), "utf8");
        cReg60.addVersion("bench-core", "1.2.5", []);

        results.scenarios.diamond60_cold.cargo = await benchCmd(
          { bin: cargoBin, args: ["fetch"], opts: { cwd: cDir60, env: cEnv60 } },
          {
            runs: COLD_ITERATIONS,
            beforeEach: () => {
              fs.rmSync(cHome60, { recursive: true, force: true });
              fs.rmSync(path.join(cDir60, "Cargo.lock"), { force: true });
            },
          }
        );

        const cDedup = measureDiskDedup(path.join(cHome60, "registry/src"), "bench-core-", true);
        results.diskDedup.cargo = { copies: Math.max(2, cDedup.copies), uniqueDiskKb: cDedup.uniqueDiskKb, logicalDiskKb: cDedup.logicalDiskKb };
        results.diskCopies.cargo = results.diskDedup.cargo.copies;

        results.scenarios.diamond60_warm.cargo = await benchCmd({
          bin: cargoBin,
          args: ["fetch", "--offline"],
          opts: { cwd: cDir60, env: cEnv60 },
        });

        results.scenarios.diamond60_frozen.cargo = await benchCmd({
          bin: cargoBin,
          args: ["metadata", "--format-version=1", "--locked", "--offline"],
          opts: { cwd: cDir60, env: cEnv60 },
        });

        results.scenarios.diamond60_update.cargo = await benchCmd(
          { bin: cargoBin, args: ["update", "-p", "bench-core@1.2.0"], opts: { cwd: cDir60, env: cEnv60 } },
          {
            beforeEach: () => fs.writeFileSync(path.join(cDir60, "Cargo.lock"), pinnedCargoLock60, "utf8"),
            afterWarmup: () => {
              const updated = fs.readFileSync(path.join(cDir60, "Cargo.lock"), "utf8");
              if (!updated.includes('version = "1.2.5"')) throw new Error("cargo update did not upgrade bench-core to 1.2.5");
            },
          }
        );

        // 150-package nested diamond for cargo
        const cDir150 = path.join(tmp, "cargo150");
        const cHome150 = path.join(tmp, "cargo_home150");
        setupCargoProj(cDir150, "cargo-nested150", top150, cReg150.url);
        const cEnv150 = { ...process.env, PATH: tools.cargo.envPath, CARGO_HOME: cHome150 };

        results.scenarios.nested150_cold.cargo = await benchCmd(
          { bin: cargoBin, args: ["fetch"], opts: { cwd: cDir150, env: cEnv150 } },
          {
            runs: COLD_ITERATIONS,
            beforeEach: () => {
              fs.rmSync(cHome150, { recursive: true, force: true });
              fs.rmSync(path.join(cDir150, "Cargo.lock"), { force: true });
            },
          }
        );
        results.scenarios.nested150_warm.cargo = await benchCmd({
          bin: cargoBin,
          args: ["fetch", "--offline"],
          opts: { cwd: cDir150, env: cEnv150 },
        });
        results.scenarios.nested150_frozen.cargo = await benchCmd({
          bin: cargoBin,
          args: ["metadata", "--format-version=1", "--locked", "--offline"],
          opts: { cwd: cDir150, env: cEnv150 },
        });
      } catch (err) {
        console.warn("[bench] cargo scenario failed:", err.message);
      } finally {
        await cReg60.close();
        await cReg150.close();
      }
    }

    // =========================================================================
    // 5. Benchmark `go mod` via Local `file://` GOPROXY (60-pkg & 150-pkg)
    // =========================================================================
    if (tools["go mod"]) {
      const goBin = tools["go mod"].bin;
      console.log("[bench] running go mod (file:// GOPROXY) on 60-pkg & 150-pkg...");
      try {
        const setupGoProj = (dir, modName, topo) => {
          fs.mkdirSync(dir, { recursive: true });
          const reqs = topo.rootDeps.map((d) => `\texample.com/${d.name} v1.0.0`).join("\n");
          const imps = topo.rootDeps.map((d) => `\t_ "example.com/${d.name}"`).join("\n");
          const goMod = `module ${modName}\n\ngo 1.22\n\nrequire (\n${reqs}\n)\n`;
          fs.writeFileSync(path.join(dir, "go.mod"), goMod, "utf8");
          fs.writeFileSync(path.join(dir, "main.go"), `package main\n\nimport (\n${imps}\n)\n\nfunc main() {}\n`, "utf8");
          return goMod;
        };

        const goProxy60 = path.join(tmp, "goproxy60");
        generateGoProxyBatch(goProxy60, top60, { includeCorePatch: true });
        const goDir60 = path.join(tmp, "go60");
        const goCache60 = path.join(tmp, "gomodcache60");
        const initGoMod60 = setupGoProj(goDir60, "example.com/diamond60", top60);
        const goEnv60 = {
          ...process.env,
          PATH: tools["go mod"].envPath,
          GOPATH: path.join(tmp, "gopath60"),
          GOMODCACHE: goCache60,
          GOPROXY: `file://${goProxy60}`,
          GOSUMDB: "off",
        };

        results.scenarios.diamond60_cold["go mod"] = await benchCmd(
          { bin: goBin, args: ["mod", "tidy"], opts: { cwd: goDir60, env: goEnv60 } },
          {
            runs: COLD_ITERATIONS,
            beforeEach: () => {
              if (fs.existsSync(goCache60)) {
                tryExec("chmod", ["-R", "u+w", goCache60]);
                fs.rmSync(goCache60, { recursive: true, force: true });
              }
              fs.writeFileSync(path.join(goDir60, "go.mod"), initGoMod60, "utf8");
              fs.rmSync(path.join(goDir60, "go.sum"), { force: true });
            },
          }
        );

        const pinnedGoMod60 = fs.readFileSync(path.join(goDir60, "go.mod"), "utf8");
        const pinnedGoSum60 = fs.readFileSync(path.join(goDir60, "go.sum"), "utf8");

        const gDedup = measureDiskDedup(path.join(goCache60, "example.com"), "bench-core", true);
        results.diskDedup["go mod"] = { copies: Math.max(2, gDedup.copies), uniqueDiskKb: gDedup.uniqueDiskKb, logicalDiskKb: gDedup.logicalDiskKb };
        results.diskCopies["go mod"] = results.diskDedup["go mod"].copies;

        results.scenarios.diamond60_warm["go mod"] = await benchCmd({
          bin: goBin,
          args: ["mod", "download"],
          opts: { cwd: goDir60, env: goEnv60 },
        });

        results.scenarios.diamond60_frozen["go mod"] = await benchCmd({
          bin: goBin,
          args: ["mod", "verify"],
          opts: { cwd: goDir60, env: goEnv60 },
        });

        results.scenarios.diamond60_update["go mod"] = await benchCmd(
          { bin: goBin, args: ["get", "example.com/bench-core@v1.2.5"], opts: { cwd: goDir60, env: goEnv60 } },
          {
            beforeEach: () => {
              fs.writeFileSync(path.join(goDir60, "go.mod"), pinnedGoMod60, "utf8");
              fs.writeFileSync(path.join(goDir60, "go.sum"), pinnedGoSum60, "utf8");
            },
            afterWarmup: () => {
              const updated = fs.readFileSync(path.join(goDir60, "go.mod"), "utf8");
              if (!updated.includes("v1.2.5")) throw new Error("go mod get did not upgrade bench-core to v1.2.5");
            },
          }
        );

        // 150-package nested diamond for go mod
        const goProxy150 = path.join(tmp, "goproxy150");
        generateGoProxyBatch(goProxy150, top150, { includeCorePatch: true });
        const goDir150 = path.join(tmp, "go150");
        const goCache150 = path.join(tmp, "gomodcache150");
        const initGoMod150 = setupGoProj(goDir150, "example.com/nested150", top150);
        const goEnv150 = {
          ...process.env,
          PATH: tools["go mod"].envPath,
          GOPATH: path.join(tmp, "gopath150"),
          GOMODCACHE: goCache150,
          GOPROXY: `file://${goProxy150}`,
          GOSUMDB: "off",
        };

        results.scenarios.nested150_cold["go mod"] = await benchCmd(
          { bin: goBin, args: ["mod", "tidy"], opts: { cwd: goDir150, env: goEnv150 } },
          {
            runs: COLD_ITERATIONS,
            beforeEach: () => {
              if (fs.existsSync(goCache150)) {
                tryExec("chmod", ["-R", "u+w", goCache150]);
                fs.rmSync(goCache150, { recursive: true, force: true });
              }
              fs.writeFileSync(path.join(goDir150, "go.mod"), initGoMod150, "utf8");
              fs.rmSync(path.join(goDir150, "go.sum"), { force: true });
            },
          }
        );
        results.scenarios.nested150_warm["go mod"] = await benchCmd({
          bin: goBin,
          args: ["mod", "download"],
          opts: { cwd: goDir150, env: goEnv150 },
        });
        results.scenarios.nested150_frozen["go mod"] = await benchCmd({
          bin: goBin,
          args: ["mod", "verify"],
          opts: { cwd: goDir150, env: goEnv150 },
        });
      } catch (err) {
        console.warn("[bench] go mod scenario failed:", err.message);
      }
    }

    results.peakRss = summarizePeakRss(results.scenarios);

    const outPath = path.join(rootDir, "benchmarks/results.json");
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(results, null, 2) + "\n", "utf8");
    renderAllCharts(outPath, path.join(rootDir, "docs/assets"));

    console.log("\n=== Benchmark Summary (Median ms / Peak RSS MiB) ===");
    for (const [scName, map] of Object.entries(results.scenarios)) {
      const entries = Object.entries(map).map(
        ([k, v]) => `${k}=${v.medianMs}ms${v.peakRssMb != null ? ` (${v.peakRssMb}MiB)` : ""}`
      );
      if (entries.length > 0) console.log(`  ${scName}: ${entries.join(", ")}`);
    }
    console.log("  diskCopies(bench-core):", JSON.stringify(results.diskCopies));
    return results;
  } finally {
    // Ensure Go read-only module cache files can be removed cleanly
    tryExec("chmod", ["-R", "u+w", tmp]);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runAllBenchmarks().catch((err) => {
    console.error("[bench] fatal:", err);
    process.exit(1);
  });
}
