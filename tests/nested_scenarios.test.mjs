import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { formatHelp, parseCliArgs, runCli } from "../bin/upkg.mjs";
import {
  PackageProvider,
  ResolutionError,
  addDependency,
  auditProject,
  cacheManage,
  checkProject,
  initProject,
  installProject,
  listProject,
  lockProject,
  matchOverride,
  outdatedProject,
  readGitHeadCommit,
  readLockfile,
  readManifest,
  removeDependency,
  searchRegistry,
  syncProject,
  tidyProject,
  treeProject,
  updateProject,
  whyProject,
} from "../lib/index.mjs";

function makeTempDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `upkg-${tag}-`));
}

function makeMemoryPkg(name, versionsMap, extra = {}) {
  const versions = {};
  for (const [ver, cfg] of Object.entries(versionsMap)) {
    const depLines = [];
    if (cfg.deps && Object.keys(cfg.deps).length > 0) {
      depLines.push("\n[dependencies]");
      for (const [k, v] of Object.entries(cfg.deps)) depLines.push(`${k} = "${v}"`);
    }
    if (cfg.dev && Object.keys(cfg.dev).length > 0) {
      depLines.push("\n[dev]");
      for (const [k, v] of Object.entries(cfg.dev)) depLines.push(`${k} = "${v}"`);
    }
    if (cfg.optional && Object.keys(cfg.optional).length > 0) {
      depLines.push("\n[optional]");
      for (const [k, v] of Object.entries(cfg.optional)) depLines.push(`${k} = "${v}"`);
    }
    if (cfg.peer && Object.keys(cfg.peer).length > 0) {
      depLines.push("\n[peer]");
      for (const [k, v] of Object.entries(cfg.peer)) depLines.push(`${k} = "${v}"`);
    }
    versions[ver] = {
      manifest: `[package]\nname = "${name}"\nversion = "${ver.replace(/^v/, "")}"\n${depLines.join("\n")}\n`,
      commit: cfg.commit || "",
      files: cfg.files || { "src/mod.up": `func ${name.replace(/[^a-zA-Z0-9_]/g, "_")}_ver() -> str { return "${ver}" }\n` },
    };
  }
  return {
    repo: extra.repo || `github.com/acme/${name}`,
    description: extra.description || `${name} library`,
    category: extra.category || "Tooling",
    versions,
  };
}

function gitInitRelease(repoDir, tag, toml, modCode) {
  if (!fs.existsSync(path.join(repoDir, ".git"))) {
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "ci@upkg.dev"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "upkg-ci"], { cwd: repoDir });
    execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: repoDir });
    execFileSync("git", ["config", "tag.gpgsign", "false"], { cwd: repoDir });
    execFileSync("git", ["config", "tag.forceSignAnnotated", "false"], { cwd: repoDir });
  }
  fs.writeFileSync(path.join(repoDir, "upkg.toml"), toml, "utf8");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src/mod.up"), modCode, "utf8");
  execFileSync("git", ["add", "-A"], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", tag || "init"], { cwd: repoDir });
  if (tag) {
    execFileSync("git", ["tag", tag], { cwd: repoDir });
  }
}

test("scenario 1: deep linear chain (depth 8) resolves cleanly and traces with why", async () => {
  const tmp = makeTempDir("deep8");
  try {
    const memoryPackages = {};
    for (let d = 8; d >= 1; d--) {
      const deps = d < 8 ? { [`layer${d + 1}`]: `layer${d + 1}@^1.0.0` } : {};
      memoryPackages[`layer${d}`] = makeMemoryPkg(`layer${d}`, { "v1.0.0": { deps } });
    }
    const appDir = path.join(tmp, "app");
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDir, "upkg.toml"),
      '[package]\nname = "deep-app"\nversion = "0.1.0"\n\n[dependencies]\nlayer1 = "layer1@^1.0.0"\n'
    );

    const res = await installProject(appDir, { cacheRoot: path.join(tmp, "cache"), memoryPackages });
    assert.equal(res.lock.packages.length, 8);
    assert.equal(res.profile.multiVersionGroups, 0);

    const why = whyProject(appDir, "layer8");
    assert.equal(why.matches.length, 1);
    assert.equal(why.matches[0].paths.length, 1);
    assert.equal(why.matches[0].paths[0].length, 9);
    assert.match(why.text, /deep-app@0\.1\.0 -> layer1@1\.0\.0 -> .* -> layer8@1\.0\.0/);

    const treeDepth2 = treeProject(appDir, { depth: 2 });
    assert.match(treeDepth2.text, /layer2@1\.0\.0/);
    assert.doesNotMatch(treeDepth2.text, /layer4@1\.0\.0/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("scenario 2: 4-way cross-depth SemVer range narrowing unifies onto one shared version", async () => {
  const tmp = makeTempDir("narrow4");
  try {
    const memoryPackages = {
      common: makeMemoryPkg("common", {
        "v1.0.0": {},
        "v1.1.0": {},
        "v1.2.0": {},
        "v1.2.3": {},
        "v1.2.5": {},
        "v1.3.0": {},
        "v2.0.0": {},
      }),
      branchA: makeMemoryPkg("branchA", { "v1.0.0": { deps: { common: "common@>=1.1.0,<1.3.0" } } }),
      branchB: makeMemoryPkg("branchB", { "v1.0.0": { deps: { branchC: "branchC@^1.0.0" } } }),
      branchC: makeMemoryPkg("branchC", { "v1.0.0": { deps: { common: "common@~1.2.0" } } }),
      branchD: makeMemoryPkg("branchD", { "v1.0.0": { deps: { common: "common@=1.2.3" } } }),
    };

    const appDir = path.join(tmp, "app");
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDir, "upkg.toml"),
      [
        "[package]",
        'name = "narrow-app"',
        'version = "0.1.0"',
        "",
        "[dependencies]",
        'common = "common@^1.0.0"',
        'branchA = "branchA@^1.0.0"',
        'branchB = "branchB@^1.0.0"',
        'branchD = "branchD@^1.0.0"',
      ].join("\n")
    );

    const res = await installProject(appDir, { cacheRoot: path.join(tmp, "cache"), memoryPackages });
    const commonNodes = res.lock.packages.filter((p) => p.name === "common");
    assert.equal(commonNodes.length, 1, "all 4 compatible constraints across depths must unify to 1 node");
    assert.equal(commonNodes[0].version, "1.2.3");
    assert.ok(res.profile.reconcilePasses >= 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("scenario 3: nested multi-version coexistence (v1 + v2 + v3), pre-1.0 strict caret isolation, and same-name different-origin isolation", async () => {
  const tmp = makeTempDir("multiver");
  try {
    const memoryPackages = {
      common: makeMemoryPkg("common", {
        "v0.1.5": {},
        "v0.2.3": {},
        "v1.2.5": {},
        "v2.0.1": {},
        "v3.1.0": {},
      }),
      api: makeMemoryPkg("api", { "v1.0.0": { deps: { common: "common@^1.0.0" } } }),
      worker: makeMemoryPkg("worker", { "v1.0.0": { deps: { common: "common@^2.0.0" } } }),
      nextgen: makeMemoryPkg("nextgen", { "v1.0.0": { deps: { common: "common@^3.0.0" } } }),
      legacyA: makeMemoryPkg("legacyA", { "v1.0.0": { deps: { common: "common@^0.1.0" } } }),
      legacyB: makeMemoryPkg("legacyB", { "v1.0.0": { deps: { common: "common@^0.2.0" } } }),
      // Same short name `util`, same version `v1.0.0`, DIFFERENT origins!
      util_org1: makeMemoryPkg("util", { "v1.0.0": {} }, { repo: "github.com/org1/util" }),
      util_org2: makeMemoryPkg("util", { "v1.0.0": {} }, { repo: "github.com/org2/util" }),
      wrap1: makeMemoryPkg("wrap1", { "v1.0.0": { deps: { util: "github.com/org1/util@v1.0.0" } } }),
      wrap2: makeMemoryPkg("wrap2", { "v1.0.0": { deps: { util: "github.com/org2/util@v1.0.0" } } }),
    };

    const appDir = path.join(tmp, "app");
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDir, "upkg.toml"),
      [
        "[package]",
        'name = "multi-app"',
        'version = "0.1.0"',
        "",
        "[dependencies]",
        'common = "common@^1.0.0"',
        'api = "api@^1.0.0"',
        'worker = "worker@^1.0.0"',
        'nextgen = "nextgen@^1.0.0"',
        'legacyA = "legacyA@^1.0.0"',
        'legacyB = "legacyB@^1.0.0"',
        'wrap1 = "wrap1@^1.0.0"',
        'wrap2 = "wrap2@^1.0.0"',
      ].join("\n")
    );

    const res = await installProject(appDir, { cacheRoot: path.join(tmp, "cache"), memoryPackages });
    const commonNodes = res.lock.packages.filter((p) => p.name === "common").map((p) => p.version).sort();
    assert.deepEqual(commonNodes, ["0.1.5", "0.2.3", "1.2.5", "2.0.1", "3.1.0"]);

    // Verify owner-first isolated edges: root & api share v1.2.5, worker gets v2.0.1, nextgen gets v3.1.0
    assert.equal(res.lock.root.dependencies.common, "github.com/acme/common@v1.2.5");
    assert.equal(res.lock.byId[res.lock.root.dependencies.api].dependencies.common, "github.com/acme/common@v1.2.5");
    assert.equal(res.lock.byId[res.lock.root.dependencies.worker].dependencies.common, "github.com/acme/common@v2.0.1");
    assert.equal(res.lock.byId[res.lock.root.dependencies.nextgen].dependencies.common, "github.com/acme/common@v3.1.0");
    assert.equal(res.lock.byId[res.lock.root.dependencies.legacyA].dependencies.common, "github.com/acme/common@v0.1.5");
    assert.equal(res.lock.byId[res.lock.root.dependencies.legacyB].dependencies.common, "github.com/acme/common@v0.2.3");

    // Verify same-name different-origin isolation
    const utilNodes = res.lock.packages.filter((p) => p.name === "util");
    assert.equal(utilNodes.length, 2);
    assert.notEqual(utilNodes[0].source, utilNodes[1].source);

    const tree = treeProject(appDir, { duplicatesOnly: true });
    assert.equal(tree.multiVersionGroups, 2);
    assert.match(tree.text, /\[isolated\]/);

    const whyCommon = whyProject(appDir, "common");
    assert.equal(whyCommon.matches.length, 5);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("scenario 4: cyclic graphs (2-cycle, 3-cycle, diamond+cycle) terminate deterministically in resolve, tree, and why", async () => {
  const tmp = makeTempDir("cycles");
  try {
    const memoryPackages = {
      cycA: makeMemoryPkg("cycA", { "v1.0.0": { deps: { cycB: "cycB@^1.0.0" } } }),
      cycB: makeMemoryPkg("cycB", { "v1.0.0": { deps: { cycC: "cycC@^1.0.0" } } }),
      cycC: makeMemoryPkg("cycC", { "v1.0.0": { deps: { cycA: "cycA@^1.0.0" } } }),
      diamond: makeMemoryPkg("diamond", { "v1.0.0": { deps: { cycC: "cycC@^1.0.0" } } }),
      pairX: makeMemoryPkg("pairX", { "v1.0.0": { deps: { pairY: "pairY@^1.0.0" } } }),
      pairY: makeMemoryPkg("pairY", { "v1.0.0": { deps: { pairX: "pairX@^1.0.0" } } }),
    };

    const appDir = path.join(tmp, "app");
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDir, "upkg.toml"),
      '[package]\nname = "cyc-app"\nversion = "0.1.0"\n\n[dependencies]\ncycA = "cycA@^1.0.0"\ndiamond = "diamond@^1.0.0"\npairX = "pairX@^1.0.0"\n'
    );

    const res = await installProject(appDir, { cacheRoot: path.join(tmp, "cache"), memoryPackages });
    assert.equal(res.lock.packages.length, 6);

    const tree = treeProject(appDir);
    assert.match(tree.text, /\(cycle\)/);
    assert.match(tree.text, /\(\*\)/);

    const whyC = whyProject(appDir, "cycC");
    assert.equal(whyC.matches.length, 1);
    assert.ok(whyC.matches[0].paths.length >= 2, "must report both diamond path and cycle chain");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("scenario 5: transitive [dev] isolation, --prod exclusion, [optional] graceful fallback, and [peer] strict/warning modes", async () => {
  const tmp = makeTempDir("scopes");
  try {
    const memoryPackages = {
      devonly: makeMemoryPkg("devonly", { "v1.0.0": {} }),
      rootdev: makeMemoryPkg("rootdev", { "v1.0.0": {} }),
      optgood: makeMemoryPkg("optgood", { "v1.0.0": {} }),
      core: makeMemoryPkg("core", { "v1.0.0": {}, "v2.0.0": {} }),
      lib: makeMemoryPkg("lib", {
        "v1.0.0": {
          deps: {},
          dev: { devonly: "devonly@^1.0.0" },
          optional: { optgood: "optgood@^1.0.0", optmissing: "optmissing@^1.0.0" },
          peer: { core: "^2.0.0" },
        },
      }),
    };

    const appDir = path.join(tmp, "app");
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDir, "upkg.toml"),
      [
        "[package]",
        'name = "scope-app"',
        'version = "0.1.0"',
        "",
        "[dependencies]",
        'lib = "lib@^1.0.0"',
        'core = "core@1.0.0"',
        "",
        "[dev]",
        'rootdev = "rootdev@^1.0.0"',
        "",
        "[optional]",
        'badlocal = "./does-not-exist"',
      ].join("\n")
    );

    const res = await installProject(appDir, { cacheRoot: path.join(tmp, "cache"), memoryPackages });
    const names = res.lock.packages.map((p) => p.name);
    assert.ok(names.includes("rootdev"), "root [dev] installed by default");
    assert.ok(!names.includes("devonly"), "transitive [dev] must never leak");
    assert.ok(names.includes("optgood"), "available optional dependency installed");
    assert.ok(res.warnings.some((w) => w.code === "OPTIONAL_SKIPPED" && w.packageName === "optmissing"));
    assert.ok(res.warnings.some((w) => w.code === "OPTIONAL_SKIPPED" && w.packageName === "badlocal"));
    assert.ok(res.warnings.some((w) => w.code === "PEER_CONFLICT" && w.packageName === "core"));

    // Strict peer mode fails loudly on incompatible peer version
    await assert.rejects(
      () => installProject(appDir, { cacheRoot: path.join(tmp, "cache"), memoryPackages, strictPeers: true }),
      (err) => err instanceof ResolutionError && err.code === "EPEERCONFLICT"
    );

    // Production mode (--prod) excludes root [dev]
    const prodRes = await installProject(appDir, { cacheRoot: path.join(tmp, "cache"), memoryPackages, prod: true });
    assert.ok(!prodRes.lock.packages.some((p) => p.name === "rootdev"));

    // Missing peer dependency test
    fs.writeFileSync(
      path.join(appDir, "upkg.toml"),
      '[package]\nname = "scope-app"\nversion = "0.1.0"\n\n[dependencies]\nlib = "lib@^1.0.0"\n'
    );
    const missWarn = await installProject(appDir, { cacheRoot: path.join(tmp, "cache"), memoryPackages });
    assert.ok(missWarn.warnings.some((w) => w.code === "PEER_MISSING"));
    await assert.rejects(
      () => installProject(appDir, { cacheRoot: path.join(tmp, "cache"), memoryPackages, strictPeers: true }),
      (err) => err instanceof ResolutionError && err.code === "EPEERMISSING"
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("scenario 6: [overrides] global, parent-scoped, deep-chain scoped, and local path patch replacement", async () => {
  const tmp = makeTempDir("overrides");
  try {
    assert.equal(matchOverride({}, ["app"], "common"), null);
    assert.equal(matchOverride({ common: "1.2.5", "pkgB>common": "2.0.1" }, ["app", "pkgB"], "common").value, "2.0.1");
    assert.equal(matchOverride({ common: "1.2.5", "pkgB>common": "2.0.1" }, ["app", "pkgA"], "common").value, "1.2.5");
    assert.equal(matchOverride({ "app>pkgA>pkgB>common": "1.0.0" }, ["app", "pkgA", "pkgB"], "common").value, "1.0.0");

    const memoryPackages = {
      common: makeMemoryPkg("common", { "v1.0.0": {}, "v1.2.5": {}, "v2.0.0": {}, "v2.0.1": {} }),
      pkgA: makeMemoryPkg("pkgA", { "v1.0.0": { deps: { common: "common@^1.0.0" } } }),
      pkgB: makeMemoryPkg("pkgB", { "v1.0.0": { deps: { common: "common@^2.0.0" } } }),
      pkgC: makeMemoryPkg("pkgC", { "v1.0.0": { deps: { common: "common@^1.0.0" } } }),
    };

    const appDir = path.join(tmp, "app");
    const patchedDir = path.join(tmp, "patched-common");
    fs.mkdirSync(appDir, { recursive: true });
    fs.mkdirSync(patchedDir, { recursive: true });
    fs.writeFileSync(path.join(patchedDir, "upkg.toml"), '[package]\nname = "common"\nversion = "9.9.9"\n');

    fs.writeFileSync(
      path.join(appDir, "upkg.toml"),
      [
        "[package]",
        'name = "ov-app"',
        'version = "0.1.0"',
        "",
        "[dependencies]",
        'pkgA = "pkgA@^1.0.0"',
        'pkgB = "pkgB@^1.0.0"',
        'pkgC = "pkgC@^1.0.0"',
        "",
        "[overrides]",
        'common = "1.0.0"',
        '"pkgB>common" = "2.0.1"',
        '"pkgC>common" = "../patched-common"',
      ].join("\n")
    );

    const res = await installProject(appDir, { cacheRoot: path.join(tmp, "cache"), memoryPackages });
    assert.equal(res.profile.overridesApplied, 3);
    assert.equal(res.lock.byId[res.lock.root.dependencies.pkgA].dependencies.common, "github.com/acme/common@v1.0.0");
    assert.equal(res.lock.byId[res.lock.root.dependencies.pkgB].dependencies.common, "github.com/acme/common@v2.0.1");
    assert.equal(res.lock.byId[res.lock.root.dependencies.pkgC].dependencies.common, "path:../patched-common");
    assert.match(treeProject(appDir).text, /\[override\]/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("scenario 7: [workspace] monorepo with cross-member workspace:* deps, catalog inheritance, and unified root lockfile", async () => {
  const tmp = makeTempDir("workspace");
  try {
    const memoryPackages = {
      logger: makeMemoryPkg("logger", { "v1.0.0": {}, "v1.4.0": {} }),
      http: makeMemoryPkg("http", { "v1.0.0": { deps: { logger: "logger@^1.0.0" } } }),
    };

    const wsDir = path.join(tmp, "mono");
    fs.mkdirSync(path.join(wsDir, "packages/core/src"), { recursive: true });
    fs.mkdirSync(path.join(wsDir, "packages/web/src"), { recursive: true });
    fs.mkdirSync(path.join(wsDir, "packages/cli/src"), { recursive: true });

    fs.writeFileSync(
      path.join(wsDir, "upkg.toml"),
      [
        "[package]",
        'name = "mono-root"',
        'version = "0.1.0"',
        "",
        "[workspace]",
        'members = ["packages/*"]',
        "",
        "[workspace.dependencies]",
        'logger = "logger@^1.0.0"',
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(wsDir, "packages/core/upkg.toml"),
      '[package]\nname = "core"\nversion = "1.2.0"\n\n[dependencies]\nlogger = { workspace = true }\n'
    );
    fs.writeFileSync(
      path.join(wsDir, "packages/web/upkg.toml"),
      '[package]\nname = "web"\nversion = "1.0.0"\n\n[dependencies]\ncore = "workspace:^1.0.0"\nhttp = "http@^1.0.0"\n'
    );
    fs.writeFileSync(
      path.join(wsDir, "packages/cli/upkg.toml"),
      '[package]\nname = "cli"\nversion = "1.0.0"\n\n[dependencies]\ncore = "workspace:*"\nweb = "workspace:*"\n'
    );

    const res = await installProject(wsDir, { cacheRoot: path.join(tmp, "cache"), memoryPackages });
    assert.deepEqual(Object.keys(res.lock.root.workspaceMembers).sort(), ["cli", "core", "web"]);
    // All workspace members + transitive http share ONE deduplicated logger@1.4.0
    const loggerNodes = res.lock.packages.filter((p) => p.name === "logger");
    assert.equal(loggerNodes.length, 1);
    assert.equal(loggerNodes[0].version, "1.4.0");
    assert.equal(res.lock.byId["workspace:packages/cli"].dependencies.core, "workspace:packages/core");
    assert.match(treeProject(wsDir).text, /\[workspace\]/);

    // Frozen check succeeds on workspace
    await checkProject(wsDir, { cacheRoot: path.join(tmp, "cache"), memoryPackages });

    // Incompatible workspace version range fails cleanly
    fs.writeFileSync(
      path.join(wsDir, "packages/web/upkg.toml"),
      '[package]\nname = "web"\nversion = "1.0.0"\n\n[dependencies]\ncore = "workspace:^2.0.0"\n'
    );
    await assert.rejects(
      () => installProject(wsDir, { cacheRoot: path.join(tmp, "cache"), memoryPackages }),
      (err) => err instanceof ResolutionError && err.code === "EWORKSPACE"
    );

    // Missing workspace catalog entry fails cleanly
    fs.writeFileSync(
      path.join(wsDir, "packages/web/upkg.toml"),
      '[package]\nname = "web"\nversion = "1.0.0"\n\n[dependencies]\nnonexistent = "workspace:*"\n'
    );
    await assert.rejects(
      () => installProject(wsDir, { cacheRoot: path.join(tmp, "cache"), memoryPackages }),
      (err) => err instanceof ResolutionError && err.code === "EWORKSPACE"
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("scenario 8: selective version updates (--patch, --minor, --major, --precise, --dry-run, --save) and outdated reporting", async () => {
  const tmp = makeTempDir("updates");
  try {
    // Initially only v1.0.0 and v1.1.0 exist
    const memoryPackages = {
      alpha: makeMemoryPkg("alpha", { "v1.0.0": {}, "v1.1.0": {} }),
      beta: makeMemoryPkg("beta", { "v1.0.0": {}, "v1.0.1": {} }),
    };

    const appDir = path.join(tmp, "app");
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDir, "upkg.toml"),
      '[package]\nname = "upd-app"\nversion = "0.1.0"\n\n[dependencies]\nalpha = "alpha@^1.0.0"\nbeta = "beta@^1.0.0"\n'
    );

    const cacheRoot = path.join(tmp, "cache");
    const initRes = await installProject(appDir, { cacheRoot, memoryPackages });
    assert.equal(initRes.lock.byId[initRes.lock.root.dependencies.alpha].version, "1.1.0");
    assert.equal(initRes.lock.byId[initRes.lock.root.dependencies.beta].version, "1.0.1");

    // New releases arrive upstream!
    memoryPackages.alpha.versions["v1.1.2"] = makeMemoryPkg("alpha", { "v1.1.2": {} }).versions["v1.1.2"];
    memoryPackages.alpha.versions["v1.3.0"] = makeMemoryPkg("alpha", { "v1.3.0": {} }).versions["v1.3.0"];
    memoryPackages.alpha.versions["v2.0.0"] = makeMemoryPkg("alpha", { "v2.0.0": {} }).versions["v2.0.0"];
    memoryPackages.beta.versions["v1.2.0"] = makeMemoryPkg("beta", { "v1.2.0": {} }).versions["v1.2.0"];

    // Normal `install` preserves lockfile pins!
    const warmRes = await installProject(appDir, { cacheRoot, memoryPackages });
    assert.equal(warmRes.lock.byId[warmRes.lock.root.dependencies.alpha].version, "1.1.0");
    assert.equal(warmRes.lock.byId[warmRes.lock.root.dependencies.beta].version, "1.0.1");

    // `outdated` detects wanted & latest accurately
    const outRows = await outdatedProject(appDir, { cacheRoot, memoryPackages, all: true });
    const alphaRow = outRows.find((r) => r.name === "alpha");
    assert.equal(alphaRow.current, "1.1.0");
    assert.equal(alphaRow.wanted, "1.3.0");
    assert.equal(alphaRow.latest, "2.0.0");
    assert.equal(alphaRow.upgradeKind, "major");

    // Dry-run patch update of alpha ONLY does not mutate up.lock
    const dryPatch = await updateProject(appDir, { cacheRoot, memoryPackages, packages: ["alpha"], level: "patch", dryRun: true });
    assert.equal(dryPatch.diff.upgraded[0].to, "1.1.2");
    assert.equal(readLockfile(appDir).byId[readLockfile(appDir).root.dependencies.alpha].version, "1.1.0");

    // Actual patch update of alpha ONLY keeps beta pinned at 1.0.1!
    const realPatch = await updateProject(appDir, { cacheRoot, memoryPackages, packages: ["alpha"], level: "patch" });
    assert.equal(realPatch.lock.byId[realPatch.lock.root.dependencies.alpha].version, "1.1.2");
    assert.equal(realPatch.lock.byId[realPatch.lock.root.dependencies.beta].version, "1.0.1");

    // Minor update of alpha moves to 1.3.0 while beta stays at 1.0.1
    const minorUpd = await updateProject(appDir, { cacheRoot, memoryPackages, packages: ["alpha"], level: "minor" });
    assert.equal(minorUpd.lock.byId[minorUpd.lock.root.dependencies.alpha].version, "1.3.0");
    assert.equal(minorUpd.lock.byId[minorUpd.lock.root.dependencies.beta].version, "1.0.1");

    // Precise update `beta@1.0.0` downgrades beta precisely
    const preciseUpd = await updateProject(appDir, { cacheRoot, memoryPackages, packages: ["beta@1.0.0"] });
    assert.equal(preciseUpd.diff.downgraded[0].to, "1.0.0");

    // Major update with `--save` updates both upkg.toml and up.lock!
    const majorUpd = await updateProject(appDir, { cacheRoot, memoryPackages, packages: ["alpha"], level: "major", save: true });
    assert.equal(majorUpd.savedManifest, true);
    assert.equal(readManifest(appDir).dependencies.alpha, "alpha@^2.0.0");
    await checkProject(appDir, { cacheRoot, memoryPackages });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("scenario 9: Highest-Compatible vs Go-style MVS resolution strategies on identical diamond graph", async () => {
  const tmp = makeTempDir("mvs");
  try {
    const memoryPackages = {
      leaf: makeMemoryPkg("leaf", { "v1.0.0": {}, "v1.1.0": {}, "v1.2.0": {}, "v1.5.0": {} }),
      midA: makeMemoryPkg("midA", { "v1.0.0": { deps: { leaf: "leaf@^1.0.0" } } }),
      midB: makeMemoryPkg("midB", { "v1.0.0": { deps: { leaf: "leaf@>=1.1.0,<2.0.0" } } }),
    };

    const appDir = path.join(tmp, "app");
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDir, "upkg.toml"),
      '[package]\nname = "mvs-app"\nversion = "0.1.0"\n\n[dependencies]\nmidA = "midA@^1.0.0"\nmidB = "midB@^1.0.0"\n'
    );

    const hi = await installProject(appDir, { cacheRoot: path.join(tmp, "c1"), memoryPackages, strategy: "highest" });
    assert.equal(hi.lock.packages.find((p) => p.name === "leaf").version, "1.5.0");

    fs.rmSync(path.join(appDir, "up.lock"));
    const mvs = await installProject(appDir, { cacheRoot: path.join(tmp, "c2"), memoryPackages, strategy: "mvs" });
    assert.equal(mvs.lock.strategy, "mvs");
    assert.equal(mvs.lock.packages.find((p) => p.name === "leaf").version, "1.1.0");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("scenario 10: lock, sync, check, audit (integrity tampering + advisories + prerelease), tidy, and cache commands", async () => {
  const tmp = makeTempDir("audit");
  try {
    const memoryPackages = {
      safe: makeMemoryPkg("safe", { "v1.0.0": {} }),
      pre: makeMemoryPkg("pre", { "v1.0.0-rc.1": {} }),
      extra: makeMemoryPkg("extra", { "v1.0.0": {} }),
    };

    const appDir = path.join(tmp, "app");
    const cacheRoot = path.join(tmp, "cache");
    initProject(appDir, { name: "audit-app" });
    assert.equal(initProject(appDir).created, false);

    await addDependency(appDir, "safe@^1.0.0", { cacheRoot, memoryPackages });
    await addDependency(appDir, "pre@1.0.0-rc.1", { cacheRoot, memoryPackages });
    await addDependency(appDir, "extra@^1.0.0", { cacheRoot, memoryPackages });

    // Lock check & sync pass
    await lockProject(appDir, { cacheRoot, memoryPackages, check: true });
    await syncProject(appDir, { cacheRoot, memoryPackages, frozen: true, offline: true });

    // Audit detects prerelease warning & matching security advisory
    const advAudit = auditProject(appDir, {
      advisories: [{ package: "safe", range: "<1.1.0", id: "UPKG-2026-001", severity: "high", summary: "Buffer bug" }],
    });
    assert.equal(advAudit.ok, false);
    assert.ok(advAudit.findings.some((f) => f.code === "ADVISORY_UPKG-2026-001"));
    assert.ok(advAudit.findings.some((f) => f.code === "PRERELEASE_VERSION"));

    // Tamper with a cached package file and verify checkProject + auditProject catch SHA-256 mismatch!
    const lock = readLockfile(appDir);
    const safePkg = lock.packages.find((p) => p.name === "safe");
    const modFile = path.join(safePkg.path, "src/mod.up");
    const originalContent = fs.readFileSync(modFile, "utf8");
    fs.writeFileSync(modFile, "// malicious edit\n");

    assert.equal(auditProject(appDir).findings.some((f) => f.code === "INTEGRITY_MISMATCH"), true);
    await assert.rejects(
      () => checkProject(appDir, { cacheRoot, memoryPackages }),
      (err) => err instanceof ResolutionError && err.code === "EINTEGRITY"
    );
    fs.writeFileSync(modFile, originalContent);

    // Remove extra without re-installing -> frozen fails -> tidy cleans orphaned node & prunes CAS!
    await removeDependency(appDir, "extra", { cacheRoot, memoryPackages, install: false });
    await assert.rejects(
      () => checkProject(appDir, { cacheRoot, memoryPackages }),
      (err) => err instanceof ResolutionError && err.code === "EFROZEN"
    );

    const tidyRes = await tidyProject(appDir, { cacheRoot, memoryPackages });
    assert.equal(tidyRes.removedNodes, 1);
    assert.ok(tidyRes.prunedObjects >= 1);
    assert.ok(tidyRes.freedBytes > 0);

    // Cache management subcommands
    assert.equal(cacheManage("dir", { cacheRoot }).cacheRoot, path.resolve(cacheRoot));
    assert.equal(cacheManage("ls", { cacheRoot }).count, 2);
    assert.equal(cacheManage("verify", { cacheRoot }).ok, true);
    assert.equal(cacheManage("prune", { cacheRoot, projectDir: appDir }).removed, 0);
    assert.equal(cacheManage("clean", { cacheRoot }).removed, 2);
    assert.throws(() => cacheManage("invalid", { cacheRoot }), /Unknown cache action/);

    // List & search
    assert.deepEqual(Object.keys(listProject(appDir).dependencies).sort(), ["pre", "safe"]);
    assert.equal((await searchRegistry("safe", { cacheRoot, memoryPackages })).length, 1);
    assert.equal((await searchRegistry("", { cacheRoot, memoryPackages })).length, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("scenario 11: real Git repositories (file://), packed-refs HEAD, commit-SHA dedupe, offline cache, and HTTP sparse registry", async () => {
  const tmp = makeTempDir("realgit");
  try {
    const cacheRoot = path.join(tmp, "cache");
    const rCommon = path.join(tmp, "r_common");
    gitInitRelease(rCommon, "v1.0.0", '[package]\nname = "common"\nversion = "1.0.0"\n', "func cv() -> int { return 1 }\n");
    execFileSync("git", ["tag", "v1.0.0-alias"], { cwd: rCommon });
    gitInitRelease(rCommon, "v1.2.0", '[package]\nname = "common"\nversion = "1.2.0"\n', "func cv() -> int { return 2 }\n");

    const rBranch = path.join(tmp, "r_branch");
    gitInitRelease(rBranch, "", '[package]\nname = "branchlib"\nversion = "0.1.0"\n', "func b() -> int { return 9 }\n");
    assert.equal(readGitHeadCommit(rBranch).length, 40);
    execFileSync("git", ["pack-refs", "--all", "--prune"], { cwd: rBranch });
    assert.equal(readGitHeadCommit(rBranch).length, 40);

    // Spin up a real local HTTP sparse registry serving /index.json and /p/common.json
    const regServer = http.createServer((req, res) => {
      if (req.url === "/index.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ packages: [{ name: "common", version: "1.2.0", description: "Common", category: "Tooling", repo: `file://${rCommon}` }] }));
        return;
      }
      if (req.url === "/p/common.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ name: "common", repo: `file://${rCommon}`, versions: ["v1.2.0", "v1.0.0"], spec: `file://${rCommon}@v1.2.0` }));
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });
    await new Promise((resolve) => regServer.listen(0, "127.0.0.1", resolve));
    const { port } = regServer.address();
    const registryUrl = `http://127.0.0.1:${port}`;

    try {
      const appDir = path.join(tmp, "app");
      fs.mkdirSync(appDir, { recursive: true });
      fs.writeFileSync(
        path.join(appDir, "upkg.toml"),
        [
          "[package]",
          'name = "git-app"',
          'version = "0.1.0"',
          "",
          "[dependencies]",
          'common = "common@^1.0.0"',
          `dupA = "file://${rCommon}@v1.0.0"`,
          `dupB = "file://${rCommon}@v1.0.0-alias"`,
          `branchlib = "file://${rBranch}"`,
        ].join("\n")
      );

      const res = await installProject(appDir, { cacheRoot, registryUrl });
      assert.equal(res.profile.commitCollapses, 1, "identical commit SHA tags must collapse to 1 node");
      // common@^1.0.0 + dupA@v1.0.0 unify via SemVer intersection, dupB collapses via commit SHA -> 2 unique packages total!
      assert.equal(res.lock.packages.length, 2);

      // Warm install hits lockfile fast path with 0 clones
      const warm = await installProject(appDir, { cacheRoot, registryUrl });
      assert.equal(warm.profile.clones, 0);

      // Offline frozen check succeeds with SHA-256 verification
      await checkProject(appDir, { cacheRoot, registryUrl });

      // Offline tag discovery without lockfile works from cached clones
      fs.rmSync(path.join(appDir, "up.lock"));
      const offline = await installProject(appDir, { cacheRoot, registryUrl, offline: true });
      assert.equal(offline.lock.packages.length, 2);

      // Re-run with --update to exercise branch fast-forward pull & tag refresh
      const updated = await installProject(appDir, { cacheRoot, registryUrl, update: true });
      assert.equal(updated.lock.packages.length, 2);

      // Real HTTP catalog search
      const found = await searchRegistry("common", { cacheRoot, registryUrl });
      assert.equal(found.length, 1);

      // Audit warns about mutable branch ref
      const aud = auditProject(appDir);
      assert.ok(aud.findings.some((f) => f.code === "UNPINNED_BRANCH"));
    } finally {
      await new Promise((resolve) => regServer.close(resolve));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("scenario 12: CLI bin/upkg.mjs end-to-end dispatch, flags, JSON output, and error diagnostics", async () => {
  const tmp = makeTempDir("cli");
  try {
    const memoryPackages = {
      kit: makeMemoryPkg("kit", { "v1.0.0": {}, "v1.2.0": {}, "v2.0.0": {} }, { description: "Kit tools" }),
    };

    const run = async (args) => {
      const stdout = [];
      const stderr = [];
      const code = await runCli(args, {
        cwd: tmp,
        memoryPackages,
        stdout: (s) => stdout.push(s),
        stderr: (s) => stderr.push(s),
      });
      return { code, out: stdout.join("\n"), err: stderr.join("\n") };
    };

    assert.match(formatHelp(), /upkg/);
    assert.deepEqual(parseCliArgs(["--depth", "2", "--upgrade-package", "a", "--upgrade-package", "b", "-u", "--json", "--", "pos"]).positionals, ["pos"]);

    assert.equal((await run(["--help"])).code, 0);
    assert.equal((await run(["--version"])).code, 0);
    assert.equal((await run(["init", "cliapp"])).code, 0);
    assert.equal((await run(["search", "kit"])).code, 0);
    assert.equal((await run(["search", "--json"])).code, 0);
    assert.equal((await run(["add", "kit@^1.0.0", "--cache-dir", path.join(tmp, "c")])).code, 0);
    assert.equal((await run(["list"])).code, 0);
    assert.equal((await run(["list", "--json"])).code, 0);
    assert.equal((await run(["install", "--profile", "--cache-dir", path.join(tmp, "c")])).code, 0);
    assert.equal((await run(["install", "--json", "--cache-dir", path.join(tmp, "c")])).code, 0);
    assert.equal((await run(["lock", "--check", "--cache-dir", path.join(tmp, "c")])).code, 0);
    assert.equal((await run(["sync", "--frozen", "--offline", "--cache-dir", path.join(tmp, "c")])).code, 0);
    assert.equal((await run(["check", "--cache-dir", path.join(tmp, "c")])).code, 0);
    assert.equal((await run(["tree"])).code, 0);
    assert.equal((await run(["why", "kit"])).code, 0);
    assert.equal((await run(["why", "missing"])).code, 1);
    assert.equal((await run(["outdated", "--cache-dir", path.join(tmp, "c")])).code, 0);
    assert.equal((await run(["outdated", "--json", "--cache-dir", path.join(tmp, "c")])).code, 0);
    assert.equal((await run(["update", "kit", "--major", "--save", "--cache-dir", path.join(tmp, "c")])).code, 0);
    assert.equal((await run(["update", "--json", "--cache-dir", path.join(tmp, "c")])).code, 0);
    assert.equal((await run(["audit"])).code, 0);
    assert.equal((await run(["audit", "--json"])).code, 0);
    assert.equal((await run(["tidy", "--cache-dir", path.join(tmp, "c")])).code, 0);
    assert.equal((await run(["cache", "ls", "--cache-dir", path.join(tmp, "c")])).code, 0);
    assert.equal((await run(["remove", "kit", "--cache-dir", path.join(tmp, "c")])).code, 0);
    assert.equal((await run(["remove", "kit"])).code, 1);

    // Usage / error paths
    assert.equal((await run(["add"])).code, 1);
    assert.equal((await run(["remove"])).code, 1);
    assert.equal((await run(["why"])).code, 1);
    assert.equal((await run(["unknown-cmd"])).code, 1);

    // Unsatisfiable constraint yields structured ECONFLICT diagnostic
    await addDependency(tmp, "kit@^9.0.0", { install: false });
    const conflict = await run(["install", "--cache-dir", path.join(tmp, "c")]);
    assert.equal(conflict.code, 1);
    assert.match(conflict.err, /ECONFLICT/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("scenario 13: error boundaries, missing manifests/lockfiles, file:// registry, and CLI edge flags", async () => {
  const tmp = makeTempDir("edges");
  try {
    const emptyDir = path.join(tmp, "empty");
    fs.mkdirSync(emptyDir, { recursive: true });

    await assert.rejects(() => addDependency(emptyDir, "foo"), /upkg\.toml not found/);
    await assert.rejects(() => removeDependency(emptyDir, "foo"), /upkg\.toml not found/);
    assert.throws(() => listProject(emptyDir), /upkg\.toml not found/);
    await assert.rejects(() => installProject(emptyDir), /upkg\.toml not found/);
    await assert.rejects(() => updateProject(emptyDir), /upkg\.toml not found/);
    await assert.rejects(() => outdatedProject(emptyDir), /upkg\.toml not found/);
    assert.throws(() => treeProject(emptyDir), /up\.lock not found/);
    assert.throws(() => whyProject(emptyDir, "x"), /up\.lock not found/);
    assert.throws(() => auditProject(emptyDir), /up\.lock not found/);

    // Manifest present but no lockfile yet
    initProject(emptyDir, { name: "edge-app", workspace: true });
    await assert.rejects(() => installProject(emptyDir, { frozen: true }), /up\.lock is missing/);
    await assert.rejects(() => outdatedProject(emptyDir), /up\.lock not found/);

    // Test file:// registry lookup and offline missing checkout error
    const regDir = path.join(tmp, "file-reg");
    fs.mkdirSync(path.join(regDir, "p"), { recursive: true });
    fs.writeFileSync(path.join(regDir, "index.json"), JSON.stringify({ packages: [{ name: "demo", version: "1.0.0", description: "Demo", category: "Tooling", repo: "github.com/acme/demo" }] }));
    fs.writeFileSync(path.join(regDir, "p/demo.json"), JSON.stringify({ name: "demo", repo: "github.com/acme/demo", versions: ["v1.0.0"], spec: "github.com/acme/demo@v1.0.0" }));

    const prov = new PackageProvider({ cacheRoot: path.join(tmp, "cache"), registryUrl: `file://${regDir}`, useCas: false });
    const meta = await prov.lookupRegistry("demo");
    assert.equal(meta.repo, "github.com/acme/demo");
    assert.equal(await prov.lookupRegistry("missing-pkg"), null);
    assert.equal((await prov.searchCatalog("demo")).length, 1);

    await assert.rejects(
      () => prov.materializePackage({ kind: "git", name: "demo", repoUrl: "github.com/acme/demo", canonRepo: "github.com/acme/demo", ref: "v1.0.0" }, { offline: true }),
      /not cached for --offline/
    );

    // Local relative dependency add + install + missing checkout audit check
    const localLib = path.join(tmp, "loclib");
    fs.mkdirSync(localLib, { recursive: true });
    fs.writeFileSync(path.join(localLib, "upkg.toml"), '[package]\nname = "loclib"\nversion = "0.1.0"\n');

    const proj = path.join(tmp, "proj");
    initProject(proj, { name: "proj" });
    await addDependency(proj, "../loclib", { cacheRoot: path.join(tmp, "cache"), useCas: false });
    await addDependency(proj, "optloc", { spec: "../loclib", optional: true, install: false });
    await addDependency(proj, "devloc", { spec: "../loclib", dev: true, install: false });
    await addDependency(proj, "peerloc", { spec: "../loclib", peer: true, install: false });
    await addDependency(proj, "buildloc", { spec: "../loclib", build: true, install: false });

    // CLI edge flags (-h, -v, --key=val, empty search, empty outdated, lock --dry-run, update --dry-run)
    const run = async (args) => {
      const stdout = [];
      const stderr = [];
      const code = await runCli(args, {
        cwd: proj,
        memoryPackages: {},
        stdout: (s) => stdout.push(s),
        stderr: (s) => stderr.push(s),
      });
      return { code, out: stdout.join("\n"), err: stderr.join("\n") };
    };
    assert.equal(parseCliArgs(["-h", "-v", "--depth=1"]).flags.depth, "1");
    assert.equal((await run(["search", "nothing"])).code, 0);
    assert.equal((await run(["outdated"])).code, 0);
    assert.equal((await run(["lock", "--dry-run"])).code, 0);
    assert.equal((await run(["update", "--patch", "--dry-run"])).code, 0);
    assert.equal((await run(["cache"])).code, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
