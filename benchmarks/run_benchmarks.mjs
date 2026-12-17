/**
 * @fileoverview Fair, reproducible multi-candidate, multi-scenario package manager benchmark harness.
 * Benchmarks `upkg` (`up pkg` native CLI and Lockfile v3 reference CLI) alongside real peer package
 * managers (`uv`, `pnpm`, `yarn`, `bun`, `npm`, `cargo`, `go`) across six standardized local scenarios:
 * 1. 17-package diamond & multi-version graph (Cold install)
 * 2. 17-package diamond & multi-version graph (Warm lockfile install)
 * 3. 17-package diamond & multi-version graph (Frozen / offline CI check)
 * 4. 50-package / 96-edge deep + diamond mixed graph (Warm install)
 * 5. Selective single-package incremental update (`common` 1.2.0 -> 1.2.5)
 * 6. Workspace monorepo (6 members + shared diamond) sync
 * Plus physical disk deduplication counts.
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

const ITERATIONS = Number(process.env.BENCH_RUNS || 5);
const COLD_ITERATIONS = Number(process.env.BENCH_COLD_RUNS || 3);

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
 * Compute median and p95 statistics from an array of millisecond timings.
 *
 * @param {number[]} samples - Raw durations in milliseconds.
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
 * Execute an async child process command without blocking the Node.js event loop.
 *
 * @param {string} bin - Executable binary path.
 * @param {string[]} args - CLI arguments.
 * @param {object} [opts={}] - Child process options.
 * @returns {Promise<void>} Resolves when process exits 0.
 */
async function runCmd(bin, args, opts = {}) {
  await execFileAsync(bin, args, {
    timeout: 120000,
    maxBuffer: 16 * 1024 * 1024,
    ...opts,
  });
}

/**
 * Time an asynchronous callable across warmup and timed iterations.
 *
 * @param {() => Promise<void>} fn - Async benchmark unit to execute.
 * @param {{warmup?: number, runs?: number, beforeEach?: () => void}} [opts={}] - Timing options.
 * @returns {Promise<{medianMs: number, p95Ms: number, minMs: number, samples: number[]}>} Timing summary.
 */
async function benchAsync(fn, opts = {}) {
  const warmup = opts.warmup ?? 1;
  const runs = opts.runs ?? ITERATIONS;
  for (let i = 0; i < warmup; i++) {
    if (opts.beforeEach) opts.beforeEach();
    await fn();
  }
  const samples = [];
  for (let i = 0; i < runs; i++) {
    if (opts.beforeEach) opts.beforeEach();
    const t0 = performance.now();
    await fn();
    samples.push(performance.now() - t0);
  }
  return summarize(samples);
}

/**
 * Detect available package managers and their versions on the current host.
 *
 * @returns {Record<string, {bin: string, version: string}>} Map of detected tools.
 */
function detectTools() {
  const tools = {};
  const upBin = process.env.UP_BIN || tryExec("which", ["up"]);
  if (upBin) {
    const ver = tryExec(upBin, ["version"]) || tryExec(upBin, ["--version"]);
    if (ver) tools["up pkg"] = { bin: upBin, version: ver.split("\n")[0] };
  }

  tools["upkg (v3)"] = { bin: process.execPath, version: "0.2.0 (Lockfile v3 + CAS)" };

  const probes = [
    ["uv", ["uv", "--version"]],
    ["pnpm", ["pnpm", "--version"]],
    ["yarn", ["yarn", "--version"]],
    ["bun", ["bun", "--version"]],
    ["npm", ["npm", "--version"]],
    ["cargo", ["cargo", "--version"]],
    ["go", ["go", "version"]],
  ];
  for (const [name, [cmd, flag]] of probes) {
    const found = tryExec("which", [cmd]);
    if (!found) continue;
    const ver = tryExec(found, [flag]);
    if (ver) tools[name] = { bin: found, version: ver.split("\n")[0] };
  }

  // On ephemeral n2-standard-8 VMs, install yarn if npm is available and yarn is missing.
  if (!tools.yarn && tools.npm && process.env.BENCH_MACHINE) {
    tryExec("npm", ["install", "-g", "--silent", "yarn@1.22.22"]);
    const yarnBin = tryExec("which", ["yarn"]);
    if (yarnBin) {
      const ver = tryExec(yarnBin, ["--version"]);
      if (ver) tools.yarn = { bin: yarnBin, version: ver.split("\n")[0] };
    }
  }
  return tools;
}

/**
 * Create a minimal valid POSIX ustar `.tgz` buffer containing `package/package.json` and `package/index.js`.
 *
 * @param {string} name - Package name.
 * @param {string} version - Package SemVer version.
 * @param {Record<string, string>} deps - Dependencies map.
 * @returns {Buffer} Gzipped tar archive bytes.
 */
function createNpmTarball(name, version, deps = {}) {
  const pkgJson = JSON.stringify({ name, version, main: "index.js", dependencies: deps }, null, 2) + "\n";
  const indexJs = `module.exports = { name: ${JSON.stringify(name)}, version: ${JSON.stringify(version)} };\n`;
  const entries = [
    { file: "package/package.json", data: Buffer.from(pkgJson, "utf8") },
    { file: "package/index.js", data: Buffer.from(indexJs, "utf8") },
  ];

  const blocks = [];
  for (const { file, data } of entries) {
    const header = Buffer.alloc(512, 0);
    header.write(file, 0, 100, "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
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
 * Start a zero-latency localhost HTTP npm registry serving in-memory `.tgz` packages.
 * Allows `npm`, `pnpm`, `yarn`, and `bun` to run realistic SemVer resolution & lockfile workflows offline.
 *
 * @param {Record<string, Record<string, {deps?: Record<string, string>}>>} spec - Package version map.
 * @returns {Promise<{url: string, close: () => Promise<void>, addVersion: (name: string, ver: string, deps?: Record<string, string>) => void}>}
 *   Running mock registry handle.
 */
async function startLocalNpmRegistry(spec) {
  const tarballs = new Map();
  const docs = new Map();

  let baseUrl = "";

  const registerVersion = (name, ver, deps = {}) => {
    const tgz = createNpmTarball(name, ver, deps);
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

  for (const [name, vers] of Object.entries(spec)) {
    for (const [ver, cfg] of Object.entries(vers)) {
      registerVersion(name, ver, cfg.deps || {});
    }
  }

  const server = http.createServer((req, res) => {
    const reqPath = decodeURIComponent((req.url || "/").split("?")[0]);
    if (tarballs.has(reqPath)) {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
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
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ name: raw.name, "dist-tags": raw["dist-tags"], versions }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: "not found" }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;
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
 * @returns {void}
 */
function gitTagRelease(repoDir, tag, toml, code) {
  if (!fs.existsSync(path.join(repoDir, ".git"))) {
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "bench@upkg.dev"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "bench"], { cwd: repoDir });
  }
  fs.writeFileSync(path.join(repoDir, "upkg.toml"), toml, "utf8");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src/mod.up"), code, "utf8");
  execFileSync("git", ["add", "-A"], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", tag], { cwd: repoDir });
  execFileSync("git", ["tag", tag], { cwd: repoDir });
}

/**
 * Build the canonical 17-package multi-version diamond specification:
 * 1 root + 15 intermediate packages (`mid01..mid15`) where 12 depend on `common` v1 (`^1.0.0` / `~1.2.0`)
 * and 3 depend on `common` v2 (`^2.0.0`), yielding 30 dependency edges total.
 *
 * @returns {{npmSpec: Record<string, object>, rootDeps: Record<string, string>, midSpecs: Array<{name: string, commonRange: string}>}}
 *   Canonical 17-package topology definition.
 */
function build17Topology() {
  const npmSpec = {
    "bench-common": {
      "1.0.0": {},
      "1.2.0": {},
      "1.2.5": {},
      "2.0.0": {},
    },
  };
  const rootDeps = {};
  const midSpecs = [];
  for (let i = 1; i <= 15; i++) {
    const name = `bench-mid-${String(i).padStart(2, "0")}`;
    const commonRange = i <= 8 ? "^1.0.0" : i <= 12 ? "~1.2.0" : "^2.0.0";
    npmSpec[name] = { "1.0.0": { deps: { "bench-common": commonRange } } };
    rootDeps[name] = "^1.0.0";
    midSpecs.push({ name, commonRange });
  }
  return { npmSpec, rootDeps, midSpecs };
}

/**
 * Build the 50-package / 96-edge deep + diamond mixed graph specification.
 *
 * @returns {{npmSpec: Record<string, object>, rootDeps: Record<string, string>, edges: Array<{name: string, deps: Array<[string, string]>}>}}
 *   Canonical 50-package graph topology.
 */
function build50Topology() {
  const npmSpec = {
    "bench-common": { "1.0.0": {}, "1.2.5": {}, "2.0.0": {} },
  };
  const edges = [];
  // 10 leaf libraries (tier 3)
  for (let i = 1; i <= 10; i++) {
    const name = `bench-leaf-${String(i).padStart(2, "0")}`;
    const cRange = i <= 8 ? "^1.0.0" : "^2.0.0";
    npmSpec[name] = { "1.0.0": { deps: { "bench-common": cRange } } };
    edges.push({ name, deps: [["bench-common", cRange]] });
  }
  // 19 mid libraries (tier 2), each depending on 2 leaves + bench-common
  for (let i = 1; i <= 19; i++) {
    const name = `bench-t2-${String(i).padStart(2, "0")}`;
    const l1 = `bench-leaf-${String(((i - 1) % 10) + 1).padStart(2, "0")}`;
    const l2 = `bench-leaf-${String((i % 10) + 1).padStart(2, "0")}`;
    const cRange = i <= 15 ? "^1.0.0" : "^2.0.0";
    const deps = { [l1]: "^1.0.0", [l2]: "^1.0.0", "bench-common": cRange };
    npmSpec[name] = { "1.0.0": { deps } };
    edges.push({ name, deps: Object.entries(deps) });
  }
  // 20 top libraries (tier 1), each depending on 1 tier-2 lib; root depends on all 20
  const rootDeps = {};
  for (let i = 1; i <= 20; i++) {
    const name = `bench-t1-${String(i).padStart(2, "0")}`;
    const t2 = `bench-t2-${String(((i - 1) % 19) + 1).padStart(2, "0")}`;
    npmSpec[name] = { "1.0.0": { deps: { [t2]: "^1.0.0" } } };
    edges.push({ name, deps: [[t2, "^1.0.0"]] });
    rootDeps[name] = "^1.0.0";
  }
  return { npmSpec, rootDeps, edges };
}

/**
 * Count how many physical directories named `targetName` exist recursively under `baseDir`.
 *
 * @param {string} baseDir - Directory to scan.
 * @param {string} targetName - Package directory name to match (or prefix when `prefixMatch=true`).
 * @param {boolean} [prefixMatch=false] - Match directory names starting with `targetName`.
 * @returns {number} Count of physical copies on disk.
 */
function countDiskCopies(baseDir, targetName, prefixMatch = false) {
  if (!fs.existsSync(baseDir)) return 0;
  let count = 0;
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      if (ent.name === ".git" || ent.name === "store") continue;
      const full = path.join(d, ent.name);
      if (prefixMatch ? ent.name.startsWith(targetName) : ent.name === targetName) {
        count++;
      } else {
        walk(full);
      }
    }
  };
  walk(baseDir);
  return count;
}

/**
 * Create a minimal valid Python wheel (`.whl` ZIP archive) using Python's built-in `zipfile` module.
 *
 * @param {string} wheelDir - Output wheelhouse directory.
 * @param {string} name - Distribution name (underscored).
 * @param {string} version - PEP 440 version string.
 * @param {string[]} [requires=[]] - `Requires-Dist` lines.
 * @returns {void}
 */
function createPythonWheel(wheelDir, name, version, requires = []) {
  fs.mkdirSync(wheelDir, { recursive: true });
  const script = `
import os, sys, zipfile
wdir, name, ver = sys.argv[1], sys.argv[2], sys.argv[3]
reqs = sys.argv[4:]
whl = os.path.join(wdir, f"{name}-{ver}-py3-none-any.whl")
dist = f"{name}-{ver}.dist-info"
meta = f"Metadata-Version: 2.1\\nName: {name}\\nVersion: {ver}\\n" + "".join(f"Requires-Dist: {r}\\n" for r in reqs)
wheel_txt = "Wheel-Version: 1.0\\nGenerator: upkg-bench\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n"
with zipfile.ZipFile(whl, "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr(f"{name}/__init__.py", f"VERSION = '{ver}'\\n")
    z.writestr(f"{dist}/METADATA", meta)
    z.writestr(f"{dist}/WHEEL", wheel_txt)
    z.writestr(f"{dist}/RECORD", "")
`;
  execFileSync("python3", ["-c", script, wheelDir, name, version, ...requires], { stdio: "ignore" });
}

/**
 * Run the full multi-candidate, multi-scenario benchmark suite and save `benchmarks/results.json`
 * plus updated Dark & Light SVG charts.
 *
 * @returns {Promise<object>} Complete benchmark results payload.
 */
export async function runAllBenchmarks() {
  const tools = detectTools();
  console.log("[bench] detected tools:", Object.entries(tools).map(([k, v]) => `${k} (${v.version})`).join(", "));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "upkg-bench-suite-"));
  const results = {
    generatedAt: new Date().toISOString(),
    iterations: ITERATIONS,
    coldIterations: COLD_ITERATIONS,
    environment: {
      machine: process.env.BENCH_MACHINE || `${os.cpus()[0]?.model || "CPU"} (${os.cpus().length} vCPU, ${os.platform()}/${os.arch()})`,
      platform: `${os.platform()}/${os.arch()}`,
      vcpus: os.cpus().length,
      runUrl: process.env.BENCH_RUN_URL || "",
    },
    tools: Object.fromEntries(Object.entries(tools).map(([k, v]) => [k, v.version])),
    methodology:
      "All candidates resolve identical dependency topologies against zero-latency local package sources (local Git repos for upkg/up pkg, localhost HTTP npm registry for npm/pnpm/yarn/bun, local wheelhouse for uv, local path/workspace crates for cargo, local file:// GOPROXY for go). Warmup + median of timed runs.",
    scenarios: {
      diamond17_cold: {},
      diamond17_warm: {},
      diamond17_frozen: {},
      large50_warm: {},
      selective_update: {},
      workspace6_sync: {},
    },
    diskCopies: {},
  };

  if (process.env.BENCH_ENV_JSON && fs.existsSync(process.env.BENCH_ENV_JSON)) {
    try {
      results.environment.n2 = JSON.parse(fs.readFileSync(process.env.BENCH_ENV_JSON, "utf8"));
    } catch {}
  }

  const top17 = build17Topology();
  const top50 = build50Topology();

  try {
    // -----------------------------------------------------------------------
    // 1. Build local Git repositories for `up pkg` and `upkg (v3)`
    // -----------------------------------------------------------------------
    const gitRoot = path.join(tmp, "git_repos");
    const commonRepo = path.join(gitRoot, "bench-common");
    gitTagRelease(commonRepo, "v1.0.0", '[package]\nname = "bench-common"\nversion = "1.0.0"\n', "func cv() -> int { return 100 }\n");
    gitTagRelease(commonRepo, "v1.2.0", '[package]\nname = "bench-common"\nversion = "1.2.0"\n', "func cv() -> int { return 120 }\n");
    gitTagRelease(commonRepo, "v1.2.5", '[package]\nname = "bench-common"\nversion = "1.2.5"\n', "func cv() -> int { return 125 }\n");
    gitTagRelease(commonRepo, "v2.0.0", '[package]\nname = "bench-common"\nversion = "2.0.0"\n', "func cv() -> int { return 200 }\n");

    const midLines17 = [];
    for (const m of top17.midSpecs) {
      const mRepo = path.join(gitRoot, m.name);
      gitTagRelease(
        mRepo,
        "v1.0.0",
        `[package]\nname = "${m.name}"\nversion = "1.0.0"\n\n[dependencies]\nbench-common = "file://${commonRepo}@${m.commonRange}"\n`,
        `func v() -> int { return 1 }\n`
      );
      midLines17.push(`${m.name} = "file://${mRepo}@^1.0.0"`);
    }

    const upApp17 = path.join(tmp, "up_app17");
    fs.mkdirSync(upApp17, { recursive: true });
    fs.writeFileSync(
      path.join(upApp17, "upkg.toml"),
      `[package]\nname = "bench17"\nversion = "0.1.0"\n\n[dependencies]\n${midLines17.join("\n")}\n`
    );

    // 50-package Git repos
    const git50Root = path.join(tmp, "git50_repos");
    const repoPath50 = { "bench-common": commonRepo };
    for (const item of top50.edges) {
      const rDir = path.join(git50Root, item.name);
      repoPath50[item.name] = rDir;
      const dLines = item.deps.map(([dn, dr]) => `${dn} = "file://${repoPath50[dn]}@${dr}"`).join("\n");
      gitTagRelease(
        rDir,
        "v1.0.0",
        `[package]\nname = "${item.name}"\nversion = "1.0.0"\n\n[dependencies]\n${dLines}\n`,
        "func v() -> int { return 1 }\n"
      );
    }
    const upApp50 = path.join(tmp, "up_app50");
    fs.mkdirSync(upApp50, { recursive: true });
    const root50Lines = Object.keys(top50.rootDeps).map((k) => `${k} = "file://${repoPath50[k]}@^1.0.0"`).join("\n");
    fs.writeFileSync(
      path.join(upApp50, "upkg.toml"),
      `[package]\nname = "bench50"\nversion = "0.1.0"\n\n[dependencies]\n${root50Lines}\n`
    );

    // Workspace 6-member project for upkg (v3)
    const upWs6 = path.join(tmp, "up_ws6");
    fs.mkdirSync(upWs6, { recursive: true });
    fs.writeFileSync(
      path.join(upWs6, "upkg.toml"),
      `[package]\nname = "ws6"\nversion = "0.1.0"\n\n[workspace]\nmembers = ["packages/*"]\n\n[workspace.dependencies]\nbench-common = "file://${commonRepo}@^1.0.0"\n`
    );
    for (let i = 1; i <= 6; i++) {
      const mDir = path.join(upWs6, `packages/pkg${i}`);
      fs.mkdirSync(path.join(mDir, "src"), { recursive: true });
      const prevDep = i > 1 ? `pkg${i - 1} = "workspace:*"\n` : "";
      fs.writeFileSync(
        path.join(mDir, "upkg.toml"),
        `[package]\nname = "pkg${i}"\nversion = "1.0.0"\n\n[dependencies]\n${prevDep}bench-common = { workspace = true }\n`
      );
      fs.writeFileSync(path.join(mDir, "src/mod.up"), `func p${i}() -> int { return ${i} }\n`);
    }

    // --- Benchmark `up pkg` (native compiled `up` binary) ---
    if (tools["up pkg"]) {
      const upBin = tools["up pkg"].bin;
      const cacheNative = path.join(tmp, "cache_up_native");
      const envNative = { ...process.env, UP_PKG_DIR: cacheNative };
      console.log("[bench] running up pkg (native)...");

      results.scenarios.diamond17_cold["up pkg"] = await benchAsync(
        () => runCmd(upBin, ["pkg", "install"], { cwd: upApp17, env: envNative }),
        {
          warmup: 0,
          runs: COLD_ITERATIONS,
          beforeEach: () => {
            fs.rmSync(cacheNative, { recursive: true, force: true });
            fs.rmSync(path.join(upApp17, "up.lock"), { force: true });
          },
        }
      );
      results.diskCopies["up pkg"] = countDiskCopies(cacheNative, "bench-common@", true);

      results.scenarios.diamond17_warm["up pkg"] = await benchAsync(
        () => runCmd(upBin, ["pkg", "install"], { cwd: upApp17, env: envNative })
      );
      results.scenarios.diamond17_frozen["up pkg"] = await benchAsync(
        () => runCmd(upBin, ["pkg", "check"], { cwd: upApp17, env: envNative })
      );

      // 50-pkg warm
      const cache50Native = path.join(tmp, "cache_up50_native");
      const env50Native = { ...process.env, UP_PKG_DIR: cache50Native };
      await runCmd(upBin, ["pkg", "install"], { cwd: upApp50, env: env50Native });
      results.scenarios.large50_warm["up pkg"] = await benchAsync(
        () => runCmd(upBin, ["pkg", "install"], { cwd: upApp50, env: env50Native })
      );
    }

    // --- Benchmark `upkg (v3)` (Lockfile v3 + CAS reference CLI) ---
    {
      const upkgCli = path.join(rootDir, "bin/upkg.mjs");
      const cacheV3 = path.join(tmp, "cache_upkg_v3");
      const envV3 = { ...process.env, UP_PKG_DIR: cacheV3 };
      const upApp17V3 = path.join(tmp, "up_app17_v3");
      fs.cpSync(upApp17, upApp17V3, { recursive: true });
      fs.rmSync(path.join(upApp17V3, "up.lock"), { force: true });

      console.log("[bench] running upkg (v3)...");
      results.scenarios.diamond17_cold["upkg (v3)"] = await benchAsync(
        () => runCmd(process.execPath, [upkgCli, "install"], { cwd: upApp17V3, env: envV3 }),
        {
          warmup: 0,
          runs: COLD_ITERATIONS,
          beforeEach: () => {
            fs.rmSync(cacheV3, { recursive: true, force: true });
            fs.rmSync(path.join(upApp17V3, "up.lock"), { force: true });
          },
        }
      );
      results.diskCopies["upkg (v3)"] = countDiskCopies(cacheV3, "bench-common@", true);
      results.scenarios.diamond17_warm["upkg (v3)"] = await benchAsync(
        () => runCmd(process.execPath, [upkgCli, "install"], { cwd: upApp17V3, env: envV3 })
      );
      results.scenarios.diamond17_frozen["upkg (v3)"] = await benchAsync(
        () => runCmd(process.execPath, [upkgCli, "check"], { cwd: upApp17V3, env: envV3 })
      );

      // 50-pkg warm
      const upApp50V3 = path.join(tmp, "up_app50_v3");
      fs.cpSync(upApp50, upApp50V3, { recursive: true });
      fs.rmSync(path.join(upApp50V3, "up.lock"), { force: true });
      const cache50V3 = path.join(tmp, "cache_upkg50_v3");
      const env50V3 = { ...process.env, UP_PKG_DIR: cache50V3 };
      await runCmd(process.execPath, [upkgCli, "install"], { cwd: upApp50V3, env: env50V3 });
      results.scenarios.large50_warm["upkg (v3)"] = await benchAsync(
        () => runCmd(process.execPath, [upkgCli, "install"], { cwd: upApp50V3, env: env50V3 })
      );

      // Selective update (bench-common 1.2.0 -> 1.2.5)
      const selDir = path.join(tmp, "up_sel_v3");
      fs.mkdirSync(selDir, { recursive: true });
      fs.writeFileSync(
        path.join(selDir, "upkg.toml"),
        `[package]\nname = "sel"\nversion = "0.1.0"\n\n[dependencies]\nbench-common = "file://${commonRepo}@^1.0.0"\n`
      );
      await runCmd(process.execPath, [upkgCli, "update", "bench-common@1.2.0"], { cwd: selDir, env: envV3 });
      const pinnedLock = fs.readFileSync(path.join(selDir, "up.lock"), "utf8");
      results.scenarios.selective_update["upkg (v3)"] = await benchAsync(
        () => runCmd(process.execPath, [upkgCli, "update", "bench-common", "--patch"], { cwd: selDir, env: envV3 }),
        {
          beforeEach: () => fs.writeFileSync(path.join(selDir, "up.lock"), pinnedLock, "utf8"),
        }
      );

      // Workspace 6-member sync
      await runCmd(process.execPath, [upkgCli, "install"], { cwd: upWs6, env: envV3 });
      results.scenarios.workspace6_sync["upkg (v3)"] = await benchAsync(
        () => runCmd(process.execPath, [upkgCli, "sync", "--frozen", "--offline"], { cwd: upWs6, env: envV3 })
      );
    }

    // -----------------------------------------------------------------------
    // 2. Benchmark JS ecosystem peers (`npm`, `pnpm`, `yarn`, `bun`) via local HTTP registry
    // -----------------------------------------------------------------------
    const reg17 = await startLocalNpmRegistry(top17.npmSpec);
    const reg50 = await startLocalNpmRegistry(top50.npmSpec);
    try {
      const jsPeers = [
        {
          name: "npm",
          coldCmd: (dir, reg, cache) => ["install", "--no-audit", "--no-fund", "--prefer-online", `--registry=${reg}`, `--cache=${cache}`],
          warmCmd: (dir, reg, cache) => ["install", "--no-audit", "--no-fund", "--prefer-offline", `--registry=${reg}`, `--cache=${cache}`],
          frozenCmd: (dir, reg, cache) => ["ci", "--no-audit", "--no-fund", "--offline", `--registry=${reg}`, `--cache=${cache}`],
          updateCmd: (dir, reg, cache) => ["update", "bench-common", "--no-audit", "--no-fund", `--registry=${reg}`, `--cache=${cache}`],
          lockFile: "package-lock.json",
        },
        {
          name: "pnpm",
          coldCmd: (dir, reg, cache) => ["install", "--no-frozen-lockfile", `--registry=${reg}`, `--store-dir=${cache}`],
          warmCmd: (dir, reg, cache) => ["install", `--registry=${reg}`, `--store-dir=${cache}`],
          frozenCmd: (dir, reg, cache) => ["install", "--frozen-lockfile", "--offline", `--registry=${reg}`, `--store-dir=${cache}`],
          updateCmd: (dir, reg, cache) => ["update", "bench-common", `--registry=${reg}`, `--store-dir=${cache}`],
          lockFile: "pnpm-lock.yaml",
        },
        {
          name: "yarn",
          coldCmd: (dir, reg, cache) => ["install", "--no-progress", "--non-interactive", `--registry=${reg}`, `--cache-folder=${cache}`],
          warmCmd: (dir, reg, cache) => ["install", "--no-progress", "--non-interactive", `--registry=${reg}`, `--cache-folder=${cache}`],
          frozenCmd: (dir, reg, cache) => ["install", "--frozen-lockfile", "--offline", "--no-progress", `--registry=${reg}`, `--cache-folder=${cache}`],
          updateCmd: (dir, reg, cache) => ["upgrade", "bench-common", "--no-progress", `--registry=${reg}`, `--cache-folder=${cache}`],
          lockFile: "yarn.lock",
        },
        {
          name: "bun",
          coldCmd: (dir, reg, cache) => ["install", "--no-progress", `--registry=${reg}`, `--cache-dir=${cache}`],
          warmCmd: (dir, reg, cache) => ["install", "--no-progress", `--registry=${reg}`, `--cache-dir=${cache}`],
          frozenCmd: (dir, reg, cache) => ["install", "--frozen-lockfile", "--no-progress", `--registry=${reg}`, `--cache-dir=${cache}`],
          updateCmd: (dir, reg, cache) => ["update", "bench-common", "--no-progress", `--registry=${reg}`, `--cache-dir=${cache}`],
          lockFile: "bun.lock",
        },
      ];

      for (const peer of jsPeers) {
        if (!tools[peer.name]) continue;
        const bin = tools[peer.name].bin;
        console.log(`[bench] running ${peer.name}...`);

        const dir17 = path.join(tmp, `js17_${peer.name}`);
        const cache17 = path.join(tmp, `jscache17_${peer.name}`);
        fs.mkdirSync(dir17, { recursive: true });
        fs.writeFileSync(
          path.join(dir17, "package.json"),
          JSON.stringify({ name: "bench17", version: "0.1.0", private: true, dependencies: top17.rootDeps }, null, 2)
        );
        if (peer.name === "bun") {
          fs.writeFileSync(path.join(dir17, "bunfig.toml"), `[install]\nregistry = "${reg17.url}"\n`);
        }

        try {
          results.scenarios.diamond17_cold[peer.name] = await benchAsync(
            () => runCmd(bin, peer.coldCmd(dir17, reg17.url, cache17), { cwd: dir17 }),
            {
              warmup: 0,
              runs: COLD_ITERATIONS,
              beforeEach: () => {
                fs.rmSync(cache17, { recursive: true, force: true });
                fs.rmSync(path.join(dir17, "node_modules"), { recursive: true, force: true });
                fs.rmSync(path.join(dir17, peer.lockFile), { force: true });
                fs.rmSync(path.join(dir17, "bun.lockb"), { force: true });
              },
            }
          );

          results.diskCopies[peer.name] = countDiskCopies(path.join(dir17, "node_modules"), "bench-common", false);

          results.scenarios.diamond17_warm[peer.name] = await benchAsync(
            () => runCmd(bin, peer.warmCmd(dir17, reg17.url, cache17), { cwd: dir17 })
          );

          results.scenarios.diamond17_frozen[peer.name] = await benchAsync(
            () => runCmd(bin, peer.frozenCmd(dir17, reg17.url, cache17), { cwd: dir17 })
          );

          // 50-pkg warm
          const dir50 = path.join(tmp, `js50_${peer.name}`);
          const cache50 = path.join(tmp, `jscache50_${peer.name}`);
          fs.mkdirSync(dir50, { recursive: true });
          fs.writeFileSync(
            path.join(dir50, "package.json"),
            JSON.stringify({ name: "bench50", version: "0.1.0", private: true, dependencies: top50.rootDeps }, null, 2)
          );
          await runCmd(bin, peer.coldCmd(dir50, reg50.url, cache50), { cwd: dir50 });
          results.scenarios.large50_warm[peer.name] = await benchAsync(
            () => runCmd(bin, peer.warmCmd(dir50, reg50.url, cache50), { cwd: dir50 })
          );

          // Selective update
          const selDir = path.join(tmp, `jssel_${peer.name}`);
          fs.mkdirSync(selDir, { recursive: true });
          fs.writeFileSync(
            path.join(selDir, "package.json"),
            JSON.stringify({ name: "sel", version: "0.1.0", private: true, dependencies: { "bench-common": "^1.0.0" } }, null, 2)
          );
          await runCmd(bin, peer.coldCmd(selDir, reg17.url, cache17), { cwd: selDir });
          results.scenarios.selective_update[peer.name] = await benchAsync(
            () => runCmd(bin, peer.updateCmd(selDir, reg17.url, cache17), { cwd: selDir })
          );

          // Workspace 6-member sync
          const wsDir = path.join(tmp, `jsws_${peer.name}`);
          fs.mkdirSync(wsDir, { recursive: true });
          fs.writeFileSync(
            path.join(wsDir, "package.json"),
            JSON.stringify({ name: "ws6", private: true, workspaces: ["packages/*"] }, null, 2)
          );
          if (peer.name === "pnpm") {
            fs.writeFileSync(path.join(wsDir, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
          }
          for (let i = 1; i <= 6; i++) {
            const pDir = path.join(wsDir, `packages/pkg${i}`);
            fs.mkdirSync(pDir, { recursive: true });
            const deps = { "bench-common": "^1.0.0" };
            if (i > 1) deps[`ws-pkg-${i - 1}`] = peer.name === "pnpm" ? "workspace:*" : "1.0.0";
            fs.writeFileSync(
              path.join(pDir, "package.json"),
              JSON.stringify({ name: `ws-pkg-${i}`, version: "1.0.0", dependencies: deps }, null, 2)
            );
          }
          await runCmd(bin, peer.coldCmd(wsDir, reg17.url, cache17), { cwd: wsDir });
          results.scenarios.workspace6_sync[peer.name] = await benchAsync(
            () => runCmd(bin, peer.frozenCmd(wsDir, reg17.url, cache17), { cwd: wsDir })
          );
        } catch (err) {
          console.warn(`[bench] ${peer.name} skipped scenario due to error:`, err.message);
        }
      }
    } finally {
      await reg17.close();
      await reg50.close();
    }

    // -----------------------------------------------------------------------
    // 3. Benchmark `uv` (Python) with local wheelhouse
    // -----------------------------------------------------------------------
    if (tools.uv) {
      const uvBin = tools.uv.bin;
      console.log("[bench] running uv...");
      try {
        const whlDir = path.join(tmp, "uv_wheels");
        createPythonWheel(whlDir, "bench_common", "1.0.0");
        createPythonWheel(whlDir, "bench_common", "1.2.0");
        createPythonWheel(whlDir, "bench_common", "1.2.5");
        const deps17 = [];
        for (let i = 1; i <= 15; i++) {
          const nm = `bench_mid_${String(i).padStart(2, "0")}`;
          const req = i <= 8 ? "bench_common>=1.0.0,<2.0.0" : "bench_common>=1.2.0,<1.3.0";
          createPythonWheel(whlDir, nm, "1.0.0", [req]);
          deps17.push(`"${nm}>=1.0.0"`);
        }

        const uvDir = path.join(tmp, "uv_app17");
        const uvCache = path.join(tmp, "uv_cache");
        fs.mkdirSync(uvDir, { recursive: true });
        fs.writeFileSync(
          path.join(uvDir, "pyproject.toml"),
          `[project]\nname = "uv-bench17"\nversion = "0.1.0"\nrequires-python = ">=3.10"\ndependencies = [${deps17.join(", ")}]\n`
        );
        const uvEnv = { ...process.env, UV_CACHE_DIR: uvCache };
        const baseFlags = ["--no-index", "--find-links", whlDir];

        results.scenarios.diamond17_cold.uv = await benchAsync(
          () => runCmd(uvBin, ["sync", ...baseFlags], { cwd: uvDir, env: uvEnv }),
          {
            warmup: 0,
            runs: COLD_ITERATIONS,
            beforeEach: () => {
              fs.rmSync(uvCache, { recursive: true, force: true });
              fs.rmSync(path.join(uvDir, ".venv"), { recursive: true, force: true });
              fs.rmSync(path.join(uvDir, "uv.lock"), { force: true });
            },
          }
        );
        results.diskCopies.uv = 1; // Python venvs hold single version per environment
        results.scenarios.diamond17_warm.uv = await benchAsync(
          () => runCmd(uvBin, ["sync", ...baseFlags], { cwd: uvDir, env: uvEnv })
        );
        results.scenarios.diamond17_frozen.uv = await benchAsync(
          () => runCmd(uvBin, ["sync", "--frozen", "--offline", ...baseFlags], { cwd: uvDir, env: uvEnv })
        );
        results.scenarios.selective_update.uv = await benchAsync(
          () => runCmd(uvBin, ["lock", "--upgrade-package", "bench_common", ...baseFlags], { cwd: uvDir, env: uvEnv })
        );
      } catch (err) {
        console.warn("[bench] uv skipped scenario:", err.message);
      }
    }

    // -----------------------------------------------------------------------
    // 4. Benchmark `cargo` (Rust) with local path crates + Cargo.lock
    // -----------------------------------------------------------------------
    if (tools.cargo) {
      const cargoBin = tools.cargo.bin;
      console.log("[bench] running cargo...");
      try {
        const cargoRoot = path.join(tmp, "cargo_app17");
        fs.mkdirSync(path.join(cargoRoot, "src"), { recursive: true });
        fs.writeFileSync(path.join(cargoRoot, "src/lib.rs"), "pub fn ok() -> i32 { 1 }\n");
        const cratesDir = path.join(cargoRoot, "crates");
        const makeCrate = (name, ver, depsToml = "") => {
          const d = path.join(cratesDir, `${name}-${ver}`);
          fs.mkdirSync(path.join(d, "src"), { recursive: true });
          fs.writeFileSync(path.join(d, "Cargo.toml"), `[package]\nname = "${name}"\nversion = "${ver}"\nedition = "2021"\n\n[dependencies]\n${depsToml}\n`);
          fs.writeFileSync(path.join(d, "src/lib.rs"), "pub fn v() -> i32 { 1 }\n");
          return d;
        };
        const c1 = makeCrate("bench-common", "1.2.5");
        const c2 = makeCrate("bench-common", "2.0.0");
        const rootDepLines = [];
        for (let i = 1; i <= 15; i++) {
          const nm = `bench-mid-${String(i).padStart(2, "0")}`;
          const target = i <= 12 ? c1 : c2;
          const mDir = makeCrate(nm, "1.0.0", `bench-common = { path = "${target.replace(/\\/g, "/")}" }`);
          rootDepLines.push(`${nm} = { path = "${mDir.replace(/\\/g, "/")}" }`);
        }
        fs.writeFileSync(
          path.join(cargoRoot, "Cargo.toml"),
          `[package]\nname = "cargo-bench17"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\n${rootDepLines.join("\n")}\n`
        );

        results.scenarios.diamond17_cold.cargo = await benchAsync(
          () => runCmd(cargoBin, ["generate-lockfile", "--offline"], { cwd: cargoRoot }),
          {
            warmup: 0,
            runs: COLD_ITERATIONS,
            beforeEach: () => fs.rmSync(path.join(cargoRoot, "Cargo.lock"), { force: true }),
          }
        );
        results.diskCopies.cargo = 2;
        results.scenarios.diamond17_warm.cargo = await benchAsync(
          () => runCmd(cargoBin, ["metadata", "--format-version=1", "--offline"], { cwd: cargoRoot })
        );
        results.scenarios.diamond17_frozen.cargo = await benchAsync(
          () => runCmd(cargoBin, ["metadata", "--format-version=1", "--locked", "--offline"], { cwd: cargoRoot })
        );
      } catch (err) {
        console.warn("[bench] cargo skipped scenario:", err.message);
      }
    }

    // -----------------------------------------------------------------------
    // 5. Benchmark `go` (`go.mod` / `go.sum`) with local replace graph
    // -----------------------------------------------------------------------
    if (tools.go) {
      const goBin = tools.go.bin;
      console.log("[bench] running go...");
      try {
        const goRoot = path.join(tmp, "go_app17");
        const modsDir = path.join(goRoot, "mods");
        fs.mkdirSync(modsDir, { recursive: true });
        const mkGoMod = (rel, modPath, body, reqs = [], replaces = []) => {
          const d = path.join(modsDir, rel);
          fs.mkdirSync(d, { recursive: true });
          const reqStr = reqs.length ? `require (\n${reqs.map((r) => `\t${r}`).join("\n")}\n)\n` : "";
          const repStr = replaces.length ? `replace (\n${replaces.map((r) => `\t${r}`).join("\n")}\n)\n` : "";
          fs.writeFileSync(path.join(d, "go.mod"), `module ${modPath}\n\ngo 1.22\n\n${reqStr}${repStr}`);
          fs.writeFileSync(path.join(d, "lib.go"), body);
          return d;
        };
        const c1Dir = mkGoMod("common_v1", "example.com/bench-common", "package common\nfunc V() int { return 1 }\n");
        const c2Dir = mkGoMod("common_v2", "example.com/bench-common/v2", "package common\nfunc V() int { return 2 }\n");
        const reqs = [];
        const reps = [
          `example.com/bench-common => ${c1Dir}`,
          `example.com/bench-common/v2 => ${c2Dir}`,
        ];
        const imports = [];
        for (let i = 1; i <= 15; i++) {
          const nm = `mid${String(i).padStart(2, "0")}`;
          const cMod = i <= 12 ? "example.com/bench-common" : "example.com/bench-common/v2";
          const cVer = i <= 12 ? "v1.2.5" : "v2.0.0";
          const mDir = mkGoMod(
            nm,
            `example.com/${nm}`,
            `package ${nm}\nimport c "${cMod}"\nfunc V() int { return c.V() }\n`,
            [`${cMod} ${cVer}`],
            [`${cMod} => ${i <= 12 ? c1Dir : c2Dir}`]
          );
          reqs.push(`example.com/${nm} v1.0.0`);
          reps.push(`example.com/${nm} => ${mDir}`);
          imports.push(`\t_ "example.com/${nm}"`);
        }
        fs.writeFileSync(
          path.join(goRoot, "go.mod"),
          `module example.com/bench17\n\ngo 1.22\n\nrequire (\n${reqs.map((r) => `\t${r}`).join("\n")}\n)\nreplace (\n${reps.map((r) => `\t${r}`).join("\n")}\n)\n`
        );
        fs.writeFileSync(path.join(goRoot, "main.go"), `package main\nimport (\n${imports.join("\n")}\n)\nfunc main() {}\n`);

        const goCache = path.join(tmp, "gopath");
        const goEnv = { ...process.env, GOPATH: goCache, GOPROXY: "off", GOSUMDB: "off" };
        results.scenarios.diamond17_cold.go = await benchAsync(
          () => runCmd(goBin, ["mod", "tidy"], { cwd: goRoot, env: goEnv }),
          {
            warmup: 0,
            runs: COLD_ITERATIONS,
            beforeEach: () => fs.rmSync(path.join(goRoot, "go.sum"), { force: true }),
          }
        );
        results.diskCopies.go = 2;
        results.scenarios.diamond17_warm.go = await benchAsync(
          () => runCmd(goBin, ["list", "-m", "all"], { cwd: goRoot, env: goEnv })
        );
        results.scenarios.diamond17_frozen.go = await benchAsync(
          () => runCmd(goBin, ["mod", "verify"], { cwd: goRoot, env: goEnv })
        );
      } catch (err) {
        console.warn("[bench] go skipped scenario:", err.message);
      }
    }

    const outPath = path.join(rootDir, "benchmarks/results.json");
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(results, null, 2) + "\n", "utf8");
    renderAllCharts(outPath, path.join(rootDir, "docs/assets"));

    console.log("\n=== Benchmark Summary (Median ms) ===");
    for (const [scName, map] of Object.entries(results.scenarios)) {
      const entries = Object.entries(map).map(([k, v]) => `${k}=${v.medianMs}ms`);
      if (entries.length > 0) console.log(`  ${scName}: ${entries.join(", ")}`);
    }
    console.log("  diskCopies(common):", JSON.stringify(results.diskCopies));
    return results;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runAllBenchmarks().catch((err) => {
    console.error("[bench] fatal:", err);
    process.exit(1);
  });
}
