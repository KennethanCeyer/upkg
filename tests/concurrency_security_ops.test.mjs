import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

import { runCli } from "../bin/upkg.mjs";
import {
  ContentStore,
  PackageProvider,
  ResolutionError,
  acquireCacheLock,
  auditProject,
  cacheManage,
  collectPublishFiles,
  createTarGzFromDir,
  extractTarGzToCas,
  hashBytesSha512,
  hashDirectorySha512,
  installProject,
  outdatedProject,
  publishProject,
  readLockfile,
  releaseCacheLock,
  runConcurrent,
  verifyIntegrity,
  verifyTarballDigest,
  withCacheLock,
} from "../lib/index.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const binPath = path.resolve(__dirname, "../bin/upkg.mjs");

function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `upkg-sec-${tag}-`));
}

function runChildCli(args, cwd, env = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [binPath, ...args],
      { cwd, env: { ...process.env, ...env }, timeout: 30000 },
      (err, stdout, stderr) => {
        if (err && typeof err.code !== "number") return reject(err);
        resolve({ code: err ? err.code : 0, stdout, stderr });
      }
    );
  });
}

function createPackageDir(baseDir, name, version, extraFiles = {}) {
  const dir = path.join(baseDir, `${name}-${version}`);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "upkg.toml"),
    `[package]\nname = "${name}"\nversion = "${version}"\nlicense = "MIT"\n`,
    "utf8"
  );
  fs.writeFileSync(path.join(dir, "src/mod.up"), `export func id() -> str { return "${name}@${version}" }\n`, "utf8");
  for (const [rel, body] of Object.entries(extraFiles)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, "utf8");
  }
  return dir;
}

test("sec 01: dual concurrent child `upkg install` processes share one cache with zero corruption (HTTP sparse registry)", async () => {
  const tmp = tmpDir("dual-http");
  try {
    const cacheRoot = path.join(tmp, "shared-cache");
    const pkgSources = path.join(tmp, "sources");
    const archives = new Map();
    const metaDocs = new Map();

    for (let i = 1; i <= 6; i++) {
      const name = `pkg${i}`;
      const dir = createPackageDir(pkgSources, name, "1.0.0");
      const gz = createTarGzFromDir(dir, "package/");
      const sha = crypto.createHash("sha256").update(gz).digest("hex");
      archives.set(`/dl/${name}/1.0.0.tar.gz`, gz);
      metaDocs.set(`/p/${name}.json`, { name, repo: `reg.local/${name}`, versions: ["v1.0.0"], sha });
    }

    const server = http.createServer((req, res) => {
      if (archives.has(req.url)) {
        res.writeHead(200, { "Content-Type": "application/gzip" });
        res.end(archives.get(req.url));
        return;
      }
      if (metaDocs.has(req.url)) {
        const d = metaDocs.get(req.url);
        const port = server.address().port;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            name: d.name,
            repo: d.repo,
            versions: d.versions,
            releases: {
              "v1.0.0": { version: "1.0.0", tarball: `http://127.0.0.1:${port}/dl/${d.name}/1.0.0.tar.gz`, sha256: d.sha },
            },
          })
        );
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const registryUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      const app1 = path.join(tmp, "app1");
      const app2 = path.join(tmp, "app2");
      const manifest = [
        "[package]",
        'name = "race-app"',
        'version = "0.1.0"',
        "",
        "[dependencies]",
        ...[1, 2, 3, 4, 5, 6].map((i) => `pkg${i} = "pkg${i}@^1.0.0"`),
      ].join("\n");
      for (const d of [app1, app2]) {
        fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(path.join(d, "upkg.toml"), manifest, "utf8");
      }

      const [r1, r2] = await Promise.all([
        runChildCli(["install", "--cache-dir", cacheRoot, "--registry", registryUrl], app1),
        runChildCli(["install", "--cache-dir", cacheRoot, "--registry", registryUrl], app2),
      ]);
      assert.equal(r1.code, 0, r1.stderr);
      assert.equal(r2.code, 0, r2.stderr);

      assert.equal(fs.readFileSync(path.join(app1, "up.lock"), "utf8"), fs.readFileSync(path.join(app2, "up.lock"), "utf8"));
      assert.equal(readLockfile(app1).packages.length, 6);
      assert.equal(cacheManage("verify", { cacheRoot }).ok, true);

      // Both apps pass strict --locked check afterward
      const [c1, c2] = await Promise.all([
        runChildCli(["install", "--locked", "--offline", "--cache-dir", cacheRoot, "--registry", registryUrl], app1),
        runChildCli(["install", "--locked", "--offline", "--cache-dir", cacheRoot, "--registry", registryUrl], app2),
      ]);
      assert.equal(c1.code, 0, c1.stderr);
      assert.equal(c2.code, 0, c2.stderr);
    } finally {
      await new Promise((r) => server.close(r));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec 02: dual concurrent child `upkg install` processes cloning the same Git repo cause zero race corruption", async () => {
  const tmp = tmpDir("dual-git");
  try {
    const cacheRoot = path.join(tmp, "shared-cache");
    const repo = path.join(tmp, "git-lib");
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "ci@upkg.dev"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "upkg-ci"], { cwd: repo });
    execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: repo });
    execFileSync("git", ["config", "tag.gpgsign", "false"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "upkg.toml"), '[package]\nname = "glib"\nversion = "1.0.0"\nlicense = "MIT"\n');
    fs.writeFileSync(path.join(repo, "src/mod.up"), "func ok() -> int { return 1 }\n");
    execFileSync("git", ["add", "-A"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "v1.0.0"], { cwd: repo });
    execFileSync("git", ["tag", "v1.0.0"], { cwd: repo });

    const app1 = path.join(tmp, "app1");
    const app2 = path.join(tmp, "app2");
    for (const d of [app1, app2]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "upkg.toml"), `[package]\nname = "gapp"\nversion = "0.1.0"\n\n[dependencies]\nglib = "file://${repo}@v1.0.0"\n`);
    }

    const [r1, r2] = await Promise.all([
      runChildCli(["install", "--cache-dir", cacheRoot], app1),
      runChildCli(["install", "--cache-dir", cacheRoot], app2),
    ]);
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(r2.code, 0, r2.stderr);
    assert.equal(cacheManage("verify", { cacheRoot }).ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec 03: acquireCacheLock reclaims stale lockfiles and times out cleanly on active locks", () => {
  const tmp = tmpDir("locks");
  try {
    const lockPath = path.join(tmp, "test.lock");
    fs.writeFileSync(lockPath, "stale");
    const oldTime = new Date(Date.now() - 120000);
    fs.utimesSync(lockPath, oldTime, oldTime);

    // Reclaims stale lock immediately
    acquireCacheLock(lockPath, { timeoutMs: 500, staleMs: 1000 });
    assert.equal(fs.existsSync(lockPath), true);

    // Active fresh lock causes timeout
    assert.throws(
      () => acquireCacheLock(lockPath, { timeoutMs: 40, staleMs: 60000 }),
      /Timed out acquiring cache lock/
    );
    releaseCacheLock(lockPath);
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec 04: withCacheLock releases lock on synchronous throw and async rejection", async () => {
  const tmp = tmpDir("lock-rel");
  try {
    const lockPath = path.join(tmp, "a.lock");
    assert.throws(() => withCacheLock(lockPath, () => { throw new Error("sync boom"); }), /sync boom/);
    assert.equal(fs.existsSync(lockPath), false);

    await assert.rejects(
      () => withCacheLock(lockPath, async () => { throw new Error("async boom"); }),
      /async boom/
    );
    assert.equal(fs.existsSync(lockPath), false);

    const val = await withCacheLock(lockPath, async () => 42);
    assert.equal(val, 42);
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec 05: SHA-512 byte and directory hashing + verifyIntegrity detect tampering", () => {
  const tmp = tmpDir("sha512");
  try {
    assert.match(hashBytesSha512("hello"), /^sha512:[0-9a-f]{128}$/);
    const dir = createPackageDir(tmp, "s512", "1.0.0");
    const d512 = hashDirectorySha512(dir);
    assert.match(d512, /^sha512:[0-9a-f]{128}$/);
    assert.equal(verifyIntegrity(dir, d512).ok, true);

    fs.writeFileSync(path.join(dir, "src/mod.up"), "tampered\n");
    assert.equal(verifyIntegrity(dir, d512).ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec 06: tampered tarball triggers EINTEGRITY and quarantines archive under quarantine/", () => {
  const tmp = tmpDir("q-tar");
  try {
    const store = new ContentStore(path.join(tmp, "cache"));
    const dir = createPackageDir(tmp, "good", "1.0.0");
    const gz = createTarGzFromDir(dir, "package/");

    assert.throws(
      () => verifyTarballDigest(gz, `sha512:${"0".repeat(128)}`, store),
      (err) => err.code === "EINTEGRITY" && /SHA-512 mismatch/.test(err.message)
    );
    const q = store.listQuarantined();
    assert.equal(q.length, 1);
    assert.match(q[0].name, /^tarball-.*\.tar\.gz$/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec 07: corrupted CAS object is detected and quarantined by store.verify({ quarantine: true }) and materialize({ verify: true })", () => {
  const tmp = tmpDir("q-cas");
  try {
    const store = new ContentStore(path.join(tmp, "cache"));
    const dir = createPackageDir(tmp, "pkg", "1.0.0");
    const ing = store.ingestDirectory(dir);
    fs.writeFileSync(path.join(ing.storePath, "src/mod.up"), "corrupt!\n");

    assert.throws(
      () => store.materialize(ing.integrity, path.join(tmp, "out"), "hardlink", { verify: true }),
      (err) => err.code === "EINTEGRITY" && /quarantined/.test(err.message)
    );
    assert.equal(store.listQuarantined().length, 1);

    // Re-ingest and tamper again to verify store.verify({ quarantine: true })
    const ing2 = store.ingestDirectory(dir);
    fs.writeFileSync(path.join(ing2.storePath, "src/mod.up"), "corrupt2!\n");
    const ver = store.verify({ quarantine: true });
    assert.equal(ver.ok, false);
    assert.ok(ver.corrupted[0].quarantinedPath);
    assert.equal(store.listQuarantined().length, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec 08: tampered sparse cache checkout is auto-quarantined and cleanly re-fetched from registry", async () => {
  const tmp = tmpDir("q-refetch");
  try {
    const cacheRoot = path.join(tmp, "cache");
    const src = createPackageDir(tmp, "refetch", "1.0.0");
    const gz = createTarGzFromDir(src, "package/");
    const gzPath = path.join(tmp, "refetch-1.0.0.tar.gz");
    fs.writeFileSync(gzPath, gz);
    const sha256 = crypto.createHash("sha256").update(gz).digest("hex");

    const regDir = path.join(tmp, "reg");
    fs.mkdirSync(path.join(regDir, "p"), { recursive: true });
    fs.writeFileSync(
      path.join(regDir, "p/refetch.json"),
      JSON.stringify({
        name: "refetch",
        repo: "reg.local/refetch",
        versions: ["v1.0.0"],
        releases: { "v1.0.0": { version: "1.0.0", tarball: `file://${gzPath}`, sha256 } },
      })
    );

    const prov = new PackageProvider({ cacheRoot, registryUrl: `file://${regDir}` });
    await prov.lookupRegistry("refetch");
    const m1 = await prov.materializePackage({ kind: "registry", name: "refetch", repoUrl: "reg.local/refetch", canonRepo: "reg.local/refetch", ref: "v1.0.0", registryName: "refetch" });
    assert.equal(prov.stats.quarantined, 0);

    // Tamper cached checkout
    fs.writeFileSync(path.join(m1.dirPath, "src/mod.up"), "evil!\n");
    const m2 = await prov.materializePackage(
      { kind: "registry", name: "refetch", repoUrl: "reg.local/refetch", canonRepo: "reg.local/refetch", ref: "v1.0.0", registryName: "refetch" },
      { expectedIntegrity: m1.integrity }
    );
    assert.equal(prov.stats.quarantined, 1);
    assert.equal(m2.integrity, m1.integrity);
    assert.equal(prov.store.listQuarantined().length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec 09: runConcurrent and materializeBatch preserve order under bounded concurrency", async () => {
  const out = await runConcurrent([10, 20, 30, 40, 50], 2, async (v, idx) => `${idx}:${v * 2}`);
  assert.deepEqual(out, ["0:20", "1:40", "2:60", "3:80", "4:100"]);
  assert.deepEqual(await runConcurrent([], 4, async (v) => v), []);

  const tmp = tmpDir("batch");
  try {
    const p1 = createPackageDir(tmp, "b1", "1.0.0");
    const p2 = createPackageDir(tmp, "b2", "1.0.0");
    const prov = new PackageProvider({ cacheRoot: path.join(tmp, "cache") });
    const mats = await prov.materializeBatch([
      { kind: "local", name: "b1", localPath: p1, repoUrl: "", canonRepo: "path:b1", ref: "" },
      { kind: "local", name: "b2", localPath: p2, repoUrl: "", canonRepo: "path:b2", ref: "" },
    ]);
    assert.equal(mats.length, 2);
    assert.equal(mats[0].manifest.package.name, "b1");
    assert.equal(mats[1].manifest.package.name, "b2");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec 10: installProject({ frozen, verifyIntegrity, quarantine }) quarantines tampered checkout", async () => {
  const tmp = tmpDir("q-frozen");
  try {
    const cacheRoot = path.join(tmp, "cache");
    const appDir = path.join(tmp, "app");
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, "upkg.toml"), '[package]\nname = "qf"\nversion = "0.1.0"\n\n[dependencies]\nlib = "lib@^1.0.0"\n');
    const memoryPackages = {
      lib: {
        repo: "github.com/acme/lib",
        versions: { "v1.0.0": { manifest: '[package]\nname = "lib"\nversion = "1.0.0"\n', files: { "src/mod.up": "func x() {}\n" } } },
      },
    };
    const res = await installProject(appDir, { cacheRoot, memoryPackages });
    const libPath = res.lock.packages[0].path;
    fs.writeFileSync(path.join(libPath, "src/mod.up"), "corrupted\n");

    await assert.rejects(
      () => installProject(appDir, { cacheRoot, memoryPackages, frozen: true, verifyIntegrity: true, quarantine: true }),
      (err) => err instanceof ResolutionError && err.code === "EINTEGRITY"
    );
    assert.equal(cacheManage("quarantine", { cacheRoot }).count, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec 11: auditProject enforces allowedLicenses, deniedLicenses, and LICENSE_UNKNOWN", async () => {
  const tmp = tmpDir("lic-audit");
  try {
    const cacheRoot = path.join(tmp, "cache");
    const appDir = path.join(tmp, "app");
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDir, "upkg.toml"),
      '[package]\nname = "lic-app"\nversion = "0.1.0"\n\n[dependencies]\nmit = "mit@^1.0.0"\ngpl = "gpl@^1.0.0"\nnolic = "nolic@^1.0.0"\n'
    );
    const memoryPackages = {
      mit: { repo: "github.com/acme/mit", versions: { "v1.0.0": { manifest: '[package]\nname = "mit"\nversion = "1.0.0"\nlicense = "MIT"\n' } } },
      gpl: { repo: "github.com/acme/gpl", versions: { "v1.0.0": { manifest: '[package]\nname = "gpl"\nversion = "1.0.0"\nlicense = "GPL-3.0"\n' } } },
      nolic: { repo: "github.com/acme/nolic", versions: { "v1.0.0": { manifest: '[package]\nname = "nolic"\nversion = "1.0.0"\n' } } },
    };
    await installProject(appDir, { cacheRoot, memoryPackages });

    const denyRes = auditProject(appDir, { deniedLicenses: ["GPL-3.0"] });
    assert.equal(denyRes.ok, false);
    assert.ok(denyRes.findings.some((f) => f.code === "LICENSE_DENIED" && f.packageId.includes("gpl")));
    assert.ok(denyRes.findings.some((f) => f.code === "LICENSE_UNKNOWN" && f.packageId.includes("nolic")));

    const allowRes = auditProject(appDir, { allowedLicenses: ["MIT", "Apache-2.0"] });
    assert.equal(allowRes.ok, false);
    assert.ok(allowRes.findings.some((f) => f.code === "LICENSE_DISALLOWED" && f.packageId.includes("gpl")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec 12: auditProject detects deprecated packages and yanked installed versions", async () => {
  const tmp = tmpDir("dep-yank");
  try {
    const cacheRoot = path.join(tmp, "cache");
    const appDir = path.join(tmp, "app");
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, "upkg.toml"), '[package]\nname = "dy"\nversion = "0.1.0"\n\n[dependencies]\nold = "old@^1.0.0"\n');
    const memoryPackages = {
      old: { repo: "github.com/acme/old", versions: { "v1.0.0": { manifest: '[package]\nname = "old"\nversion = "1.0.0"\nlicense = "MIT"\n' } } },
    };
    await installProject(appDir, { cacheRoot, memoryPackages });

    const res = auditProject(appDir, {
      deprecated: { old: "Use newpkg instead" },
      yanked: { old: ["1.0.0"] },
    });
    assert.equal(res.ok, false);
    assert.ok(res.findings.some((f) => f.code === "DEPRECATED_PACKAGE"));
    assert.ok(res.findings.some((f) => f.code === "YANKED_VERSION"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec 13: auditProject detects SHA-512 mismatch independently", async () => {
  const tmp = tmpDir("aud-512");
  try {
    const cacheRoot = path.join(tmp, "cache");
    const appDir = path.join(tmp, "app");
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, "upkg.toml"), '[package]\nname = "a512"\nversion = "0.1.0"\n\n[dependencies]\nlib = "lib@^1.0.0"\n');
    const memoryPackages = {
      lib: { repo: "github.com/acme/lib", versions: { "v1.0.0": { manifest: '[package]\nname = "lib"\nversion = "1.0.0"\n' } } },
    };
    await installProject(appDir, { cacheRoot, memoryPackages });
    const lp = path.join(appDir, "up.lock");
    fs.writeFileSync(
      lp,
      fs.readFileSync(lp, "utf8").replace(/integrity_sha512 = "sha512:[0-9a-f]{128}"/, `integrity_sha512 = "sha512:${"a".repeat(128)}"`),
      "utf8"
    );
    const aud = auditProject(appDir);
    assert.equal(aud.ok, false);
    assert.ok(aud.findings.some((f) => f.code === "INTEGRITY_SHA512_MISMATCH"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec 14: outdatedProject --json reports direct and transitive Current / Wanted / Latest cleanly", async () => {
  const tmp = tmpDir("outdated-json");
  try {
    const cacheRoot = path.join(tmp, "cache");
    const appDir = path.join(tmp, "app");
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, "upkg.toml"), '[package]\nname = "oj"\nversion = "0.1.0"\n\n[dependencies]\na = "a@^1.0.0"\n');
    const memoryPackages = {
      a: {
        repo: "github.com/acme/a",
        versions: { "v1.0.0": { manifest: '[package]\nname = "a"\nversion = "1.0.0"\n\n[dependencies]\nb = "b@^1.0.0"\n' } },
      },
      b: { repo: "github.com/acme/b", versions: { "v1.0.0": { manifest: '[package]\nname = "b"\nversion = "1.0.0"\n' } } },
    };
    await installProject(appDir, { cacheRoot, memoryPackages });

    memoryPackages.a.versions["v1.2.0"] = { manifest: '[package]\nname = "a"\nversion = "1.2.0"\n' };
    memoryPackages.b.versions["v2.0.0"] = { manifest: '[package]\nname = "b"\nversion = "2.0.0"\n' };

    const rows = await outdatedProject(appDir, { cacheRoot, memoryPackages, all: true });
    assert.equal(rows.length, 2);
    assert.equal(rows.find((r) => r.name === "a").wanted, "1.2.0");
    assert.equal(rows.find((r) => r.name === "b").latest, "2.0.0");
    assert.equal(rows.find((r) => r.name === "b").section, "transitive");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec 15: publishProject --dry-run passes cleanly for complete package and respects .upkgignore", () => {
  const tmp = tmpDir("pub-ok");
  try {
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "scratch"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "upkg.toml"),
      '[package]\nname = "my-lib"\nversion = "1.2.3"\ndescription = "Fast library"\nlicense = "MIT"\nentry = "src/main.up"\n'
    );
    fs.writeFileSync(path.join(tmp, "src/main.up"), "export func hi() -> int { return 1 }\n");
    fs.writeFileSync(path.join(tmp, "README.md"), "# my-lib\n");
    fs.writeFileSync(path.join(tmp, "LICENSE"), "MIT\n");
    fs.writeFileSync(path.join(tmp, ".upkgignore"), "# ignore temp files\n*.tmp\nscratch/\nsecret.env\n");
    fs.writeFileSync(path.join(tmp, "debug.tmp"), "ignored");
    fs.writeFileSync(path.join(tmp, "scratch/notes.txt"), "ignored");
    fs.writeFileSync(path.join(tmp, "secret.env"), "SECRET=1");

    const rep = publishProject(tmp, { dryRun: true, strict: true });
    assert.equal(rep.ok, true);
    assert.equal(rep.dryRun, true);
    assert.equal(rep.errors.length, 0);
    assert.equal(rep.warnings.length, 0);
    assert.match(rep.sha256, /^sha256:[0-9a-f]{64}$/);
    assert.match(rep.sha512, /^sha512:[0-9a-f]{128}$/);
    assert.ok(rep.tarballBytes > 0);
    const paths = rep.files.map((f) => f.path);
    assert.ok(paths.includes("upkg.toml"));
    assert.ok(paths.includes("README.md"));
    assert.ok(paths.includes("LICENSE"));
    assert.ok(!paths.includes("debug.tmp"));
    assert.ok(!paths.includes("scratch/notes.txt"));
    assert.ok(!paths.includes("secret.env"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec 16: publishProject warns on missing README/LICENSE/description and fails in --strict mode", () => {
  const tmp = tmpDir("pub-warn");
  try {
    fs.writeFileSync(path.join(tmp, "upkg.toml"), '[package]\nname = "minimal"\nversion = "0.1.0"\n');
    const soft = publishProject(tmp, { dryRun: true, strict: false });
    assert.equal(soft.ok, true);
    const codes = soft.warnings.map((w) => w.code);
    assert.ok(codes.includes("MISSING_README"));
    assert.ok(codes.includes("MISSING_LICENSE_FILE"));
    assert.ok(codes.includes("MISSING_DESCRIPTION"));
    assert.ok(codes.includes("MISSING_LICENSE_FIELD"));

    const strict = publishProject(tmp, { dryRun: true, strict: true });
    assert.equal(strict.ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec 17: publishProject rejects invalid name, invalid version, missing entry, and oversized packages", () => {
  const tmp = tmpDir("pub-err");
  try {
    fs.writeFileSync(
      path.join(tmp, "upkg.toml"),
      '[package]\nname = "bad name!"\nversion = "not-semver"\nentry = "src/missing.up"\n'
    );
    fs.writeFileSync(path.join(tmp, "big.bin"), Buffer.alloc(2048, 65));
    const rep = publishProject(tmp, { dryRun: true, maxBytes: 1024 });
    assert.equal(rep.ok, false);
    const codes = rep.errors.map((e) => e.code);
    assert.ok(codes.includes("INVALID_NAME"));
    assert.ok(codes.includes("INVALID_VERSION"));
    assert.ok(codes.includes("MISSING_ENTRY"));
    assert.ok(codes.includes("PACKAGE_TOO_LARGE"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec 18: publishProject throws ENOMANIFEST when upkg.toml is missing", () => {
  const tmp = tmpDir("pub-nom");
  try {
    assert.throws(() => publishProject(tmp), (err) => err instanceof ResolutionError && err.code === "ENOMANIFEST");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec 19: collectPublishFiles excludes .git, node_modules, dist, and up.lock automatically", () => {
  const tmp = tmpDir("pub-excl");
  try {
    fs.mkdirSync(path.join(tmp, ".git"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "node_modules/x"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "dist"), { recursive: true });
    fs.writeFileSync(path.join(tmp, ".git/HEAD"), "ref");
    fs.writeFileSync(path.join(tmp, "node_modules/x/a.js"), "x");
    fs.writeFileSync(path.join(tmp, "dist/out.js"), "x");
    fs.writeFileSync(path.join(tmp, "up.lock"), "lock");
    fs.writeFileSync(path.join(tmp, "upkg.toml"), '[package]\nname = "c"\nversion = "0.1.0"\n');

    const { files } = collectPublishFiles(tmp);
    assert.deepEqual(files.map((f) => f.path), ["upkg.toml"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec 20: CLI `upkg publish --dry-run` works in JSON, human, and --strict modes", async () => {
  const tmp = tmpDir("cli-pub");
  try {
    fs.writeFileSync(path.join(tmp, "upkg.toml"), '[package]\nname = "clipub"\nversion = "0.2.0"\n');
    const run = async (args) => {
      const out = [];
      const err = [];
      const code = await runCli(args, { cwd: tmp, stdout: (s) => out.push(s), stderr: (s) => err.push(s) });
      return { code, out: out.join("\n"), err: err.join("\n") };
    };
    const r1 = await run(["publish", "--dry-run"]);
    assert.equal(r1.code, 0);
    assert.match(r1.out, /Publish \(dry-run\) clipub@0\.2\.0/);
    assert.match(r1.out, /MISSING_README/);

    const r2 = await run(["publish", "--dry-run", "--strict"]);
    assert.equal(r2.code, 1);

    const r3 = await run(["publish", "--dry-run", "--json"]);
    assert.equal(r3.code, 0);
    assert.equal(JSON.parse(r3.out).package.name, "clipub");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec 21: CLI `upkg audit --allow-license / --deny-license` and `upkg cache quarantine` work end-to-end", async () => {
  const tmp = tmpDir("cli-aud");
  try {
    const cacheRoot = path.join(tmp, "cache");
    const memoryPackages = {
      mit: { repo: "github.com/acme/mit", versions: { "v1.0.0": { manifest: '[package]\nname = "mit"\nversion = "1.0.0"\nlicense = "MIT"\n' } } },
      gpl: { repo: "github.com/acme/gpl", versions: { "v1.0.0": { manifest: '[package]\nname = "gpl"\nversion = "1.0.0"\nlicense = "GPL-3.0"\n' } } },
    };
    fs.writeFileSync(path.join(tmp, "upkg.toml"), '[package]\nname = "ca"\nversion = "0.1.0"\n\n[dependencies]\nmit = "mit@^1.0.0"\ngpl = "gpl@^1.0.0"\n');
    const run = async (args) => {
      const out = [];
      const err = [];
      const code = await runCli(args, { cwd: tmp, memoryPackages, stdout: (s) => out.push(s), stderr: (s) => err.push(s) });
      return { code, out: out.join("\n"), err: err.join("\n") };
    };
    assert.equal((await run(["install", "--single-version", "--features", "default", "--cache-dir", cacheRoot])).code, 0);
    assert.equal((await run(["install", "--locked", "--cache-dir", cacheRoot])).code, 0);
    const bad = await run(["audit", "--deny-license", "GPL-3.0"]);
    assert.equal(bad.code, 1);
    assert.match(bad.out, /LICENSE_DENIED/);
    const ok = await run(["audit", "--allow-license", "MIT,GPL-3.0"]);
    assert.equal(ok.code, 0);
    const q = await run(["cache", "quarantine", "--cache-dir", cacheRoot]);
    assert.equal(q.code, 0);
    assert.equal(JSON.parse(q.out).count, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec 22: extractTarGzToCas rejects unsafe path-traversal entries and empty tarballs", () => {
  const tmp = tmpDir("unsafe-tar");
  try {
    const store = new ContentStore(path.join(tmp, "cache"));
    // Empty archive
    const emptyGz = createTarGzFromDir(tmp, "package/", []);
    assert.throws(() => extractTarGzToCas(emptyGz, "", store, ""), /no regular files/);

    // Craft a tar entry with `../escape.txt`
    const header = Buffer.alloc(512, 0);
    header.write("../escape.txt", 0, 100, "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write("00000000005\0", 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii");
    header.write("        ", 148, 8, "ascii");
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    const body = Buffer.alloc(512, 0);
    body.write("hello");
    const tar = Buffer.concat([header, body, Buffer.alloc(1024, 0)]);
    const badGz = zlib.gzipSync(tar);
    assert.throws(() => extractTarGzToCas(badGz, "", store, ""), /Unsafe tar entry path/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec 23: ContentStore.quarantinePath returns empty string for non-existent paths and preserves reason JSON", () => {
  const tmp = tmpDir("q-noop");
  try {
    const store = new ContentStore(path.join(tmp, "cache"));
    assert.equal(store.quarantinePath(path.join(tmp, "missing"), "x", "reason"), "");
    assert.deepEqual(store.listQuarantined(), []);
    const target = path.join(tmp, "bad-dir");
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "a.txt"), "bad");
    const qPath = store.quarantinePath(target, "bad/label", "corrupted");
    assert.ok(qPath && fs.existsSync(qPath));
    const list = store.listQuarantined();
    assert.equal(list.length, 1);
    assert.equal(list[0].reason, "corrupted");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec 24: CLI mirror usage errors and verification failure return exit code 1", async () => {
  const tmp = tmpDir("cli-mir-err");
  try {
    const run = async (args) => {
      const out = [];
      const err = [];
      const code = await runCli(args, { cwd: tmp, stdout: (s) => out.push(s), stderr: (s) => err.push(s) });
      return { code, out: out.join("\n"), err: err.join("\n") };
    };
    assert.equal((await run(["mirror"])).code, 1);
    assert.equal((await run(["mirror", "bad", tmp])).code, 1);
    assert.equal((await run(["mirror", "verify", path.join(tmp, "nope")])).code, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sec 25: CLI `upkg publish --dry-run` reports errors cleanly in human mode on broken manifest", async () => {
  const tmp = tmpDir("cli-pub-err");
  try {
    fs.writeFileSync(path.join(tmp, "upkg.toml"), '[package]\nname = "bad name"\nversion = "oops"\n');
    const out = [];
    const code = await runCli(["publish", "--dry-run"], { cwd: tmp, stdout: (s) => out.push(s), stderr: () => {} });
    assert.equal(code, 1);
    assert.match(out.join("\n"), /\[ERROR\] INVALID_NAME/);
    assert.match(out.join("\n"), /\[ERROR\] INVALID_VERSION/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
