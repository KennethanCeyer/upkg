import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  PackageProvider,
  ResolutionError,
  checkProject,
  expandManifestFeatures,
  filterCandidates,
  formatConflictChain,
  installProject,
  linkWorkspaceMembers,
  makeDiamondConflictNode,
  makeNoVersionsNode,
  readLockfile,
  solveBacktracking,
} from "../lib/index.mjs";

function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `upkg-stress-${tag}-`));
}

/**
 * Helper to create a declarative in-memory PubGrub universe for `solveBacktracking`.
 */
function makeUniverse(spec) {
  return async (pkgName) => {
    const entry = spec[pkgName];
    if (!entry) return null;
    const versions = Object.keys(entry.versions || {});
    const yanked = new Set(entry.yanked || []);
    return {
      versions,
      yanked,
      getDeps: async (ver, activeFeatures) => {
        const vEntry = entry.versions[ver];
        if (!vEntry) return [];
        if (typeof vEntry === "function") return vEntry(activeFeatures);
        return vEntry;
      },
    };
  };
}

function makeMemPkg(name, versionsMap, extra = {}) {
  const versions = {};
  for (const [ver, cfg] of Object.entries(versionsMap)) {
    const lines = [`[package]`, `name = "${name}"`, `version = "${ver.replace(/^v/, "")}"`];
    if (cfg.license) lines.push(`license = "${cfg.license}"`);
    if (cfg.features && Object.keys(cfg.features).length > 0) {
      lines.push("", "[features]");
      for (const [fk, fv] of Object.entries(cfg.features)) {
        lines.push(`${fk} = [${fv.map((x) => `"${x}"`).join(", ")}]`);
      }
    }
    if (cfg.deps && Object.keys(cfg.deps).length > 0) {
      lines.push("", "[dependencies]");
      for (const [k, v] of Object.entries(cfg.deps)) {
        lines.push(typeof v === "string" ? `${k} = "${v}"` : `${k} = ${v.inline}`);
      }
    }
    if (cfg.optional && Object.keys(cfg.optional).length > 0) {
      lines.push("", "[optional]");
      for (const [k, v] of Object.entries(cfg.optional)) lines.push(`${k} = "${v}"`);
    }
    versions[ver] = {
      manifest: `${lines.join("\n")}\n`,
      yanked: Boolean(cfg.yanked),
      license: cfg.license || extra.license || "",
      files: { "src/mod.up": `func v() -> str { return "${ver}" }\n` },
    };
  }
  return { repo: extra.repo || `github.com/acme/${name}`, versions, license: extra.license || "" };
}

test("stress 01: diamond backtracking downgrades A from 2.0.0 to 1.5.0 to satisfy B -> core@^1.0.0", async () => {
  const fetch = makeUniverse({
    A: {
      versions: {
        "2.0.0": [{ name: "core", constraint: "^2.0.0" }],
        "1.5.0": [{ name: "core", constraint: "^1.0.0" }],
        "1.0.0": [{ name: "core", constraint: "^1.0.0" }],
      },
    },
    B: { versions: { "1.0.0": [{ name: "core", constraint: "^1.0.0" }] } },
    core: { versions: { "1.0.0": [], "1.4.0": [], "2.0.0": [] } },
  });
  const res = await solveBacktracking(
    { rootName: "app", rootVersion: "1.0.0", rootDeps: [{ name: "A", constraint: ">=1.0.0" }, { name: "B", constraint: "^1.0.0" }] },
    fetch
  );
  assert.equal(res.solution.get("A"), "1.5.0");
  assert.equal(res.solution.get("B"), "1.0.0");
  assert.equal(res.solution.get("core"), "1.4.0");
  assert.ok(res.backtracks >= 1);
});

test("stress 02: multi-level 3-tier backtracking finds valid combination across A -> B -> C -> D", async () => {
  const fetch = makeUniverse({
    A: {
      versions: {
        "2.0.0": [{ name: "B", constraint: "^2.0.0" }],
        "1.0.0": [{ name: "B", constraint: "^1.0.0" }],
      },
    },
    B: {
      versions: {
        "2.0.0": [{ name: "C", constraint: "^2.0.0" }],
        "1.2.0": [{ name: "C", constraint: "^2.0.0" }],
        "1.1.0": [{ name: "C", constraint: "^1.0.0" }],
      },
    },
    C: {
      versions: {
        "2.0.0": [{ name: "D", constraint: "^2.0.0" }],
        "1.0.0": [{ name: "D", constraint: "^1.0.0" }],
      },
    },
    D: { versions: { "1.3.0": [], "2.0.0": [] } },
    pinD: { versions: { "1.0.0": [{ name: "D", constraint: "^1.0.0" }] } },
  });
  const res = await solveBacktracking(
    { rootName: "app", rootVersion: "1.0.0", rootDeps: [{ name: "A", constraint: "*" }, { name: "pinD", constraint: "^1.0.0" }] },
    fetch
  );
  assert.equal(res.solution.get("A"), "1.0.0");
  assert.equal(res.solution.get("B"), "1.1.0");
  assert.equal(res.solution.get("C"), "1.0.0");
  assert.equal(res.solution.get("D"), "1.3.0");
  assert.ok(res.backtracks >= 2);
});

test("stress 03: unsatisfiable diamond conflict emits PubGrub causal derivation tree", async () => {
  const fetch = makeUniverse({
    foo: { versions: { "1.2.0": [{ name: "shared", constraint: "^2.0.0" }] } },
    bar: { versions: { "1.0.0": [{ name: "shared", constraint: "^1.0.0" }] } },
    shared: { versions: { "1.0.0": [], "1.2.0": [], "2.0.0": [] } },
  });
  await assert.rejects(
    () =>
      solveBacktracking(
        { rootName: "my-app", rootVersion: "0.1.0", rootDeps: [{ name: "foo", constraint: "^1.0.0" }, { name: "bar", constraint: "^1.0.0" }] },
        fetch
      ),
    (err) => {
      assert.ok(err instanceof ResolutionError);
      assert.equal(err.code, "ECONFLICT");
      assert.ok(err.derivation);
      assert.match(err.message, /my-app@0\.1\.0/);
      assert.match(err.message, /shared/);
      assert.match(err.message, /hint:/);
      return true;
    }
  );
});

test("stress 04: backtracking exhaustion across >4 versions truncates diagnostic cleanly", async () => {
  const aVers = {};
  for (let i = 1; i <= 6; i++) aVers[`1.${i}.0`] = [{ name: "leaf", constraint: "^2.0.0" }];
  const fetch = makeUniverse({
    A: { versions: aVers },
    B: { versions: { "1.0.0": [{ name: "leaf", constraint: "^1.0.0" }] } },
    leaf: { versions: { "1.0.0": [], "2.0.0": [] } },
  });
  await assert.rejects(
    () =>
      solveBacktracking(
        { rootName: "trunc-app", rootVersion: "1.0.0", rootDeps: [{ name: "A", constraint: "^1.0.0" }, { name: "B", constraint: "^1.0.0" }] },
        fetch
      ),
    (err) => {
      assert.equal(err.code, "ECONFLICT");
      assert.equal(err.derivation.kind, "backtrack_exhausted");
      assert.match(err.message, /other version\(s\) of A also failed/);
      return true;
    }
  );
});

test("stress 05: single unsatisfiable constraint produces no_versions leaf derivation", async () => {
  const fetch = makeUniverse({
    onlyOld: { versions: { "1.0.0": [], "1.1.0": [] } },
  });
  await assert.rejects(
    () => solveBacktracking({ rootName: "app", rootVersion: "1.0.0", rootDeps: [{ name: "onlyOld", constraint: "^3.0.0" }] }, fetch),
    (err) => {
      assert.equal(err.code, "ECONFLICT");
      assert.equal(err.derivation.kind, "no_versions");
      assert.match(err.message, /no version of onlyOld satisfies '\^3\.0\.0'/);
      return true;
    }
  );
});

test("stress 06: 2-cycle graph in PubGrub solver terminates cleanly when compatible", async () => {
  const fetch = makeUniverse({
    ping: { versions: { "1.0.0": [{ name: "pong", constraint: "^1.0.0" }] } },
    pong: { versions: { "1.2.0": [{ name: "ping", constraint: "^1.0.0" }] } },
  });
  const res = await solveBacktracking(
    { rootName: "app", rootVersion: "1.0.0", rootDeps: [{ name: "ping", constraint: "^1.0.0" }] },
    fetch
  );
  assert.equal(res.solution.get("ping"), "1.0.0");
  assert.equal(res.solution.get("pong"), "1.2.0");
});

test("stress 07: 3-cycle with incompatible back-edge backtracks to compatible cycle version", async () => {
  const fetch = makeUniverse({
    a: { versions: { "2.0.0": [{ name: "b", constraint: "^1.0.0" }], "1.0.0": [{ name: "b", constraint: "^1.0.0" }] } },
    b: { versions: { "1.0.0": [{ name: "c", constraint: "^1.0.0" }] } },
    c: { versions: { "1.0.0": [{ name: "a", constraint: "^1.0.0" }] } },
  });
  const res = await solveBacktracking(
    { rootName: "cyc", rootVersion: "1.0.0", rootDeps: [{ name: "a", constraint: "*" }] },
    fetch
  );
  assert.equal(res.solution.get("a"), "1.0.0");
  assert.equal(res.solution.get("b"), "1.0.0");
  assert.equal(res.solution.get("c"), "1.0.0");
  assert.ok(res.backtracks >= 1);
});

test("stress 08: unsatisfiable cycle back-edge fails with diamond_conflict instead of looping", async () => {
  const fetch = makeUniverse({
    a: { versions: { "2.0.0": [{ name: "b", constraint: "^1.0.0" }] } },
    b: { versions: { "1.0.0": [{ name: "a", constraint: "^1.0.0" }] } },
  });
  await assert.rejects(
    () => solveBacktracking({ rootName: "badcyc", rootVersion: "1.0.0", rootDeps: [{ name: "a", constraint: "^2.0.0" }] }, fetch),
    (err) => err instanceof ResolutionError && err.code === "ECONFLICT"
  );
});

test("stress 09: self-referencing package terminates cleanly", async () => {
  const fetch = makeUniverse({
    selfie: { versions: { "1.0.0": [{ name: "selfie", constraint: "^1.0.0" }] } },
  });
  const res = await solveBacktracking(
    { rootName: "app", rootVersion: "1.0.0", rootDeps: [{ name: "selfie", constraint: "^1.0.0" }] },
    fetch
  );
  assert.equal(res.solution.get("selfie"), "1.0.0");
});

test("stress 10: yanked versions skipped by default in PubGrub solver", async () => {
  const fetch = makeUniverse({
    lib: { versions: { "1.0.0": [], "1.2.0": [], "1.3.0": [] }, yanked: ["1.3.0"] },
  });
  const res = await solveBacktracking(
    { rootName: "app", rootVersion: "1.0.0", rootDeps: [{ name: "lib", constraint: "^1.0.0" }] },
    fetch
  );
  assert.equal(res.solution.get("lib"), "1.2.0");
});

test("stress 11: yanked version allowed when preserved in lockfile", async () => {
  const fetch = makeUniverse({
    lib: { versions: { "1.0.0": [], "1.3.0": [] }, yanked: ["1.3.0"] },
  });
  const res = await solveBacktracking(
    { rootName: "app", rootVersion: "1.0.0", rootDeps: [{ name: "lib", constraint: "^1.0.0" }] },
    fetch,
    { lockedVersions: { lib: "1.3.0" } }
  );
  assert.equal(res.solution.get("lib"), "1.3.0");
});

test("stress 12: yanked version allowed when exact-pinned via =1.3.0", async () => {
  const fetch = makeUniverse({
    lib: { versions: { "1.0.0": [], "1.3.0": [] }, yanked: ["1.3.0"] },
  });
  const res = await solveBacktracking(
    { rootName: "app", rootVersion: "1.0.0", rootDeps: [{ name: "lib", constraint: "=1.3.0" }] },
    fetch
  );
  assert.equal(res.solution.get("lib"), "1.3.0");
});

test("stress 13: all matching versions yanked fails with yanked note in causal error", async () => {
  const fetch = makeUniverse({
    lib: { versions: { "2.0.0": [], "2.1.0": [] }, yanked: ["2.0.0", "2.1.0"] },
  });
  await assert.rejects(
    () => solveBacktracking({ rootName: "app", rootVersion: "1.0.0", rootDeps: [{ name: "lib", constraint: "^2.0.0" }] }, fetch),
    (err) => {
      assert.equal(err.code, "ECONFLICT");
      assert.match(err.message, /yanked/);
      return true;
    }
  );
});

test("stress 14: prerelease opt-in via explicit prerelease pin and caret vs global allowPrerelease", async () => {
  const fetch = makeUniverse({
    beta: { versions: { "1.0.0-alpha.1": [], "1.0.0-rc.1": [], "1.1.0-alpha.1": [], "0.9.0": [] } },
  });
  const r1 = await solveBacktracking(
    { rootName: "app", rootVersion: "1.0.0", rootDeps: [{ name: "beta", constraint: "^1.0.0-alpha.1" }] },
    fetch
  );
  assert.equal(r1.solution.get("beta"), "1.0.0-rc.1");

  const r2 = await solveBacktracking(
    { rootName: "app", rootVersion: "1.0.0", rootDeps: [{ name: "beta", constraint: ">=1.0.0-alpha.1" }] },
    fetch,
    { allowPrerelease: true }
  );
  assert.equal(r2.solution.get("beta"), "1.1.0-alpha.1");
});

test("stress 15: SemVer build metadata ignored in precedence & compound ranges work in solver", async () => {
  const fetch = makeUniverse({
    meta: { versions: { "1.2.0+build.1": [], "1.5.0+sha.abc": [], "2.0.0+exp": [] } },
  });
  const res = await solveBacktracking(
    { rootName: "app", rootVersion: "1.0.0", rootDeps: [{ name: "meta", constraint: ">=1.2.0 <2.0.0" }] },
    fetch
  );
  assert.equal(res.solution.get("meta"), "1.5.0+sha.abc");
});

test("stress 16: MVS strategy in PubGrub solver selects lowest compatible version", async () => {
  const fetch = makeUniverse({
    a: { versions: { "1.0.0": [{ name: "b", constraint: ">=1.1.0 <2.0.0" }], "1.5.0": [{ name: "b", constraint: "^1.0.0" }] } },
    b: { versions: { "1.0.0": [], "1.1.0": [], "1.4.0": [], "1.9.0": [] } },
  });
  const res = await solveBacktracking(
    { rootName: "app", rootVersion: "1.0.0", rootDeps: [{ name: "a", constraint: "^1.0.0" }] },
    fetch,
    { strategy: "mvs" }
  );
  assert.equal(res.solution.get("a"), "1.0.0");
  assert.equal(res.solution.get("b"), "1.1.0");
});

test("stress 17: lockfile preference keeps pinned version during PubGrub solve", async () => {
  const fetch = makeUniverse({
    lib: { versions: { "1.0.0": [], "1.2.0": [], "1.8.0": [] } },
  });
  const res = await solveBacktracking(
    { rootName: "app", rootVersion: "1.0.0", rootDeps: [{ name: "lib", constraint: "^1.0.0" }] },
    fetch,
    { lockedVersions: new Map([["lib", "1.2.0"]]) }
  );
  assert.equal(res.solution.get("lib"), "1.2.0");
});

test("stress 18: PubGrub propagates feature sets across transitive dependencies", async () => {
  const fetch = makeUniverse({
    a: { versions: { "1.0.0": [{ name: "b", constraint: "^1.0.0", features: ["tls"] }] } },
    b: { versions: { "1.0.0": [] } },
  });
  const res = await solveBacktracking(
    { rootName: "app", rootVersion: "1.0.0", rootDeps: [{ name: "a", constraint: "^1.0.0", features: ["http2"] }] },
    fetch
  );
  assert.deepEqual([...res.features.get("a")], ["http2"]);
  assert.deepEqual([...res.features.get("b")], ["tls"]);
});

test("stress 19: optional dependencies in PubGrub do not cause hard conflicts", async () => {
  const fetch = makeUniverse({
    a: { versions: { "1.0.0": [{ name: "missing_opt", constraint: "^9.0.0", optional: true }] } },
  });
  const res = await solveBacktracking(
    { rootName: "app", rootVersion: "1.0.0", rootDeps: [{ name: "a", constraint: "^1.0.0" }] },
    fetch
  );
  assert.equal(res.solution.get("a"), "1.0.0");
  assert.equal(res.solution.has("missing_opt"), false);
});

test("stress 20: maxSteps guard prevents runaway search", async () => {
  const fetch = makeUniverse({
    a: { versions: { "1.0.0": [{ name: "b", constraint: "^1.0.0" }], "2.0.0": [{ name: "b", constraint: "^1.0.0" }] } },
    b: { versions: { "1.0.0": [{ name: "c", constraint: "^1.0.0" }] } },
    c: { versions: { "1.0.0": [] } },
  });
  await assert.rejects(
    () => solveBacktracking({ rootName: "app", rootVersion: "1.0.0", rootDeps: [{ name: "a", constraint: "*" }] }, fetch, { maxSteps: 1 }),
    (err) => err instanceof ResolutionError && err.code === "ECONFLICT" && /exceeded 1/.test(err.message)
  );
});

test("stress 21: resolveGraph with singleVersion=true backtracks diamond graph end-to-end", async () => {
  const tmp = tmpDir("sv-ok");
  try {
    const memoryPackages = {
      core: makeMemPkg("core", { "v1.0.0": {}, "v1.4.0": {}, "v2.0.0": {} }),
      foo: makeMemPkg("foo", {
        "v1.0.0": { deps: { core: "core@^1.0.0" } },
        "v1.5.0": { deps: { core: "core@^1.0.0" } },
        "v2.0.0": { deps: { core: "core@^2.0.0" } },
      }),
      bar: makeMemPkg("bar", { "v1.0.0": { deps: { core: "core@^1.0.0" } } }),
    };
    const appDir = path.join(tmp, "app");
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDir, "upkg.toml"),
      '[package]\nname = "sv-app"\nversion = "0.1.0"\n\n[resolution]\nsingle_version = true\n\n[dependencies]\nfoo = "foo@>=1.0.0"\nbar = "bar@^1.0.0"\n'
    );

    const res = await installProject(appDir, { cacheRoot: path.join(tmp, "cache"), memoryPackages });
    assert.equal(res.lock.packages.filter((p) => p.name === "core").length, 1);
    assert.equal(res.lock.packages.find((p) => p.name === "foo").version, "1.5.0");
    assert.equal(res.lock.packages.find((p) => p.name === "core").version, "1.4.0");
    assert.ok(res.profile.backtracks >= 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("stress 22: resolveGraph with singleVersion=true fails with PubGrub derivation on unsatisfiable diamond", async () => {
  const tmp = tmpDir("sv-fail");
  try {
    const memoryPackages = {
      core: makeMemPkg("core", { "v1.0.0": {}, "v2.0.0": {} }),
      foo: makeMemPkg("foo", { "v1.0.0": { deps: { core: "core@^2.0.0" } } }),
      bar: makeMemPkg("bar", { "v1.0.0": { deps: { core: "core@^1.0.0" } } }),
    };
    const appDir = path.join(tmp, "app");
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDir, "upkg.toml"),
      '[package]\nname = "sv-bad"\nversion = "0.1.0"\n\n[dependencies]\nfoo = "foo@^1.0.0"\nbar = "bar@^1.0.0"\n'
    );
    await assert.rejects(
      () => installProject(appDir, { cacheRoot: path.join(tmp, "cache"), memoryPackages, singleVersion: true }),
      (err) => err instanceof ResolutionError && err.code === "ECONFLICT" && /core/.test(err.message) && /hint:/.test(err.message)
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("stress 23: [overrides] resolves an otherwise unsatisfiable singleVersion diamond", async () => {
  const tmp = tmpDir("sv-ov");
  try {
    const memoryPackages = {
      core: makeMemPkg("core", { "v1.0.0": {}, "v2.0.0": {} }),
      foo: makeMemPkg("foo", { "v1.0.0": { deps: { core: "core@^2.0.0" } } }),
      bar: makeMemPkg("bar", { "v1.0.0": { deps: { core: "core@^1.0.0" } } }),
    };
    const appDir = path.join(tmp, "app");
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDir, "upkg.toml"),
      '[package]\nname = "sv-ov"\nversion = "0.1.0"\n\n[dependencies]\nfoo = "foo@^1.0.0"\nbar = "bar@^1.0.0"\n\n[overrides]\ncore = "2.0.0"\n'
    );
    const res = await installProject(appDir, { cacheRoot: path.join(tmp, "cache"), memoryPackages, singleVersion: true });
    assert.equal(res.lock.packages.find((p) => p.name === "core").version, "2.0.0");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("stress 24: resolveGraph skips yanked versions unless exact-pinned", async () => {
  const tmp = tmpDir("yank-graph");
  try {
    const memoryPackages = {
      lib: makeMemPkg("lib", { "v1.0.0": {}, "v1.1.0": {}, "v1.2.0": { yanked: true } }),
    };
    const appDir = path.join(tmp, "app");
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDir, "upkg.toml"),
      '[package]\nname = "yank-app"\nversion = "0.1.0"\n\n[dependencies]\nlib = "lib@^1.0.0"\n'
    );
    const res = await installProject(appDir, { cacheRoot: path.join(tmp, "cache"), memoryPackages });
    assert.equal(res.lock.packages.find((p) => p.name === "lib").version, "1.1.0");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("stress 25: feature flags activate dep:<optional> and propagate sub-features to transitive deps", async () => {
  const tmp = tmpDir("feats");
  try {
    const memoryPackages = {
      serde: makeMemPkg("serde", { "v1.0.0": { features: { derive: [], default: [] } } }),
      codec: makeMemPkg("codec", {
        "v1.0.0": {
          features: { default: [], json: ["dep:serde", "serde/derive"], full: ["json"] },
          optional: { serde: "serde@^1.0.0" },
        },
      }),
    };
    const appDir = path.join(tmp, "app");
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDir, "upkg.toml"),
      '[package]\nname = "feat-app"\nversion = "0.1.0"\n\n[dependencies]\ncodec = { spec = "codec@^1.0.0", features = ["full"] }\n'
    );
    const res = await installProject(appDir, { cacheRoot: path.join(tmp, "cache"), memoryPackages });
    const codecNode = res.lock.packages.find((p) => p.name === "codec");
    const serdeNode = res.lock.packages.find((p) => p.name === "serde");
    assert.ok(codecNode.features.includes("full"));
    assert.ok(codecNode.features.includes("json"));
    assert.ok(serdeNode, "dep:serde must activate optional serde dependency");
    assert.ok(serdeNode.features.includes("derive"));
    assert.equal(codecNode.dependencies.serde, serdeNode.id);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("stress 26: expandManifestFeatures handles default, optional bare alias, weak dep?/feat, and disable default", () => {
  const man = {
    features: { default: ["tls"], tls: ["crypto", "net?/async"], extra: ["dep:zlib"] },
    optional: { crypto: "crypto@^1.0.0", zlib: "zlib@^1.0.0", net: "net@^1.0.0" },
  };
  const withDef = expandManifestFeatures(man, ["extra"], true);
  assert.deepEqual(withDef.enabled, ["crypto", "default", "extra", "tls"]);
  assert.ok(withDef.activatedOptionals.has("crypto"));
  assert.ok(withDef.activatedOptionals.has("zlib"));
  assert.ok(!withDef.activatedOptionals.has("net"));
  assert.deepEqual(withDef.depFeatures.net, ["async"]);

  const noDef = expandManifestFeatures(man, [], false);
  assert.deepEqual(noDef.enabled, []);
  assert.equal(noDef.activatedOptionals.size, 0);
});

test("stress 27: workspace linkWorkspaceMembers creates local symlinks and resolves dev-dependencies separately", async () => {
  const tmp = tmpDir("ws-link");
  try {
    const memoryPackages = {
      shared: makeMemPkg("shared", { "v1.0.0": {} }),
      devkit: makeMemPkg("devkit", { "v1.0.0": {} }),
    };
    const ws = path.join(tmp, "ws");
    fs.mkdirSync(path.join(ws, "packages/a/src"), { recursive: true });
    fs.mkdirSync(path.join(ws, "packages/b/src"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, "upkg.toml"),
      '[package]\nname = "ws"\nversion = "0.1.0"\n\n[workspace]\nmembers = ["packages/*"]\n\n[workspace.dependencies]\nshared = "shared@^1.0.0"\n'
    );
    fs.writeFileSync(
      path.join(ws, "packages/a/upkg.toml"),
      '[package]\nname = "a"\nversion = "1.0.0"\n\n[dependencies]\nshared = { workspace = true }\n\n[dev-dependencies]\ndevkit = "devkit@^1.0.0"\n'
    );
    fs.writeFileSync(
      path.join(ws, "packages/b/upkg.toml"),
      '[package]\nname = "b"\nversion = "1.0.0"\n\n[dependencies]\na = "workspace:^1.0.0"\n'
    );

    const res = await installProject(ws, { cacheRoot: path.join(tmp, "cache"), memoryPackages, linkWorkspace: true });
    assert.ok(res.lock.packages.some((p) => p.name === "devkit"));
    assert.ok(fs.existsSync(path.join(ws, ".upkg/workspace/a/upkg.toml")));
    assert.ok(fs.existsSync(path.join(ws, ".upkg/workspace/b/upkg.toml")));

    // --prod drops workspace dev-dependencies
    const prodRes = await installProject(ws, { cacheRoot: path.join(tmp, "cache"), memoryPackages, prod: true });
    assert.ok(!prodRes.lock.packages.some((p) => p.name === "devkit"));
    assert.deepEqual(linkWorkspaceMembers(ws, []), {});
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("stress 28: workspace + singleVersion backtracking resolves shared transitive constraints across members", async () => {
  const tmp = tmpDir("ws-sv");
  try {
    const memoryPackages = {
      core: makeMemPkg("core", { "v1.0.0": {}, "v2.0.0": {} }),
      m1lib: makeMemPkg("m1lib", { "v2.0.0": { deps: { core: "core@^2.0.0" } }, "v1.0.0": { deps: { core: "core@^1.0.0" } } }),
      m2lib: makeMemPkg("m2lib", { "v1.0.0": { deps: { core: "core@^1.0.0" } } }),
    };
    const ws = path.join(tmp, "ws");
    fs.mkdirSync(path.join(ws, "packages/m1"), { recursive: true });
    fs.mkdirSync(path.join(ws, "packages/m2"), { recursive: true });
    fs.writeFileSync(path.join(ws, "upkg.toml"), '[package]\nname = "ws"\nversion = "0.1.0"\n\n[workspace]\nmembers = ["packages/*"]\n');
    fs.writeFileSync(path.join(ws, "packages/m1/upkg.toml"), '[package]\nname = "m1"\nversion = "0.1.0"\n\n[dependencies]\nm1lib = "m1lib@*"\n');
    fs.writeFileSync(path.join(ws, "packages/m2/upkg.toml"), '[package]\nname = "m2"\nversion = "0.1.0"\n\n[dependencies]\nm2lib = "m2lib@^1.0.0"\n');

    const res = await installProject(ws, { cacheRoot: path.join(tmp, "cache"), memoryPackages, singleVersion: true });
    assert.equal(res.lock.packages.find((p) => p.name === "m1lib").version, "1.0.0");
    assert.equal(res.lock.packages.find((p) => p.name === "core").version, "1.0.0");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("stress 29: offline fallback resolves from disk-cached registry metadata and prevLock", async () => {
  const tmp = tmpDir("offline-fb");
  try {
    const cacheRoot = path.join(tmp, "cache");
    const regDir = path.join(cacheRoot, "registry");
    fs.mkdirSync(regDir, { recursive: true });
    fs.writeFileSync(
      path.join(regDir, "cachedpkg.json"),
      JSON.stringify({ name: "cachedpkg", repo: "github.com/acme/cachedpkg", versions: ["v1.0.0"] })
    );
    const prov = new PackageProvider({ cacheRoot, registryUrl: "http://127.0.0.1:1" });
    const meta = await prov.lookupRegistry("cachedpkg", { offline: true });
    assert.equal(meta.repo, "github.com/acme/cachedpkg");
    assert.equal(await prov.lookupRegistry("never-cached", { offline: true }), null);

    // Corrupted cached JSON returns null cleanly
    fs.writeFileSync(path.join(regDir, "badjson.json"), "{not-json");
    assert.equal(await prov.lookupRegistry("badjson", { offline: true }), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("stress 30: lockfile tampering detection fails under --frozen and --locked", async () => {
  const tmp = tmpDir("lock-tamper");
  try {
    const memoryPackages = { pkg: makeMemPkg("pkg", { "v1.0.0": {} }) };
    const appDir = path.join(tmp, "app");
    const cacheRoot = path.join(tmp, "cache");
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, "upkg.toml"), '[package]\nname = "tapp"\nversion = "0.1.0"\n\n[dependencies]\npkg = "pkg@^1.0.0"\n');

    await installProject(appDir, { cacheRoot, memoryPackages });
    await installProject(appDir, { cacheRoot, memoryPackages, locked: true });

    // Tamper with integrity field in up.lock
    const lp = path.join(appDir, "up.lock");
    const tampered = fs.readFileSync(lp, "utf8").replace(/integrity = "sha256:[0-9a-f]{64}"/, `integrity = "sha256:${"0".repeat(64)}"`);
    fs.writeFileSync(lp, tampered, "utf8");

    await assert.rejects(
      () => checkProject(appDir, { cacheRoot, memoryPackages }),
      (err) => err instanceof ResolutionError && err.code === "EINTEGRITY"
    );
    await assert.rejects(
      () => installProject(appDir, { cacheRoot, memoryPackages, locked: true }),
      (err) => err instanceof ResolutionError && err.code === "EFROZEN"
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("stress 31: SHA-512 lockfile digest is written and verified on checkProject", async () => {
  const tmp = tmpDir("sha512-lock");
  try {
    const memoryPackages = { pkg: makeMemPkg("pkg", { "v1.0.0": {} }) };
    const appDir = path.join(tmp, "app");
    const cacheRoot = path.join(tmp, "cache");
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, "upkg.toml"), '[package]\nname = "s512"\nversion = "0.1.0"\n\n[dependencies]\npkg = "pkg@^1.0.0"\n');

    const res = await installProject(appDir, { cacheRoot, memoryPackages });
    const lock = readLockfile(appDir);
    assert.match(res.lock.packages[0].integritySha512, /^sha512:[0-9a-f]{128}$/);
    assert.equal(lock.packages[0].integritySha512, res.lock.packages[0].integritySha512);

    // Tamper only integrity_sha512 in up.lock
    const lp = path.join(appDir, "up.lock");
    fs.writeFileSync(
      lp,
      fs.readFileSync(lp, "utf8").replace(/integrity_sha512 = "sha512:[0-9a-f]{128}"/, `integrity_sha512 = "sha512:${"f".repeat(128)}"`),
      "utf8"
    );
    await assert.rejects(
      () => checkProject(appDir, { cacheRoot, memoryPackages }),
      (err) => err instanceof ResolutionError && err.code === "EINTEGRITY" && /SHA-512/.test(err.message)
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("stress 32: formatConflictChain handles null, unknown kind, yanked diamond, and no_versions cleanly", () => {
  assert.match(formatConflictChain(null, "app@1.0.0"), /unknown conflict/);
  assert.match(formatConflictChain({ kind: "mystery", pkg: "x" }, "app@1.0.0"), /Dependency conflict on x/);
  const d = makeDiamondConflictNode({
    pkg: "core",
    constraints: [
      { from: "a@1.0.0", constraint: "^1.0.0", chain: ["app", "a@1.0.0", "core"] },
      { from: "b@1.0.0", constraint: "^2.0.0", chain: ["app", "b@1.0.0", "core"] },
    ],
    available: ["1.0.0", "2.0.0"],
    yanked: ["1.5.0"],
  });
  const text = formatConflictChain(d, "app@1.0.0");
  assert.match(text, /yanked version\(s\) \[1\.5\.0\] were excluded/);
  const nv = makeNoVersionsNode({ pkg: "z", constraint: "^9.0.0", requesterChain: ["app", "z"], available: [], yanked: ["9.0.0"] });
  assert.match(formatConflictChain(nv), /are yanked and skipped/);
});

test("stress 33: filterCandidates handles empty constraints, exact pins, yanked exclusion, and locked promotion", () => {
  const out = filterCandidates(
    ["v1.0.0", "v1.1.0", "v1.2.0", "v1.3.0"],
    new Set(["v1.3.0"]),
    [{ from: "root", constraint: "^1.0.0", chain: [] }],
    { strategy: "highest", allowPrerelease: false, lockedVersion: "v1.1.0" }
  );
  assert.deepEqual(out.candidates, ["v1.1.0", "v1.2.0", "v1.0.0"]);
  assert.deepEqual(out.skippedYanked, ["v1.3.0"]);
});

test("stress 34: deep 6-tier diamond backtracking across wide version space resolves deterministically", async () => {
  const fetch = makeUniverse({
    t1: { versions: { "2.0.0": [{ name: "t2", constraint: "^2.0.0" }], "1.0.0": [{ name: "t2", constraint: "^1.0.0" }] } },
    t2: { versions: { "2.0.0": [{ name: "t3", constraint: "^2.0.0" }], "1.0.0": [{ name: "t3", constraint: "^1.0.0" }] } },
    t3: { versions: { "2.0.0": [{ name: "t4", constraint: "^2.0.0" }], "1.0.0": [{ name: "t4", constraint: "^1.0.0" }] } },
    t4: { versions: { "2.0.0": [{ name: "t5", constraint: "^2.0.0" }], "1.0.0": [{ name: "t5", constraint: "^1.0.0" }] } },
    t5: { versions: { "2.0.0": [{ name: "t6", constraint: "^2.0.0" }], "1.0.0": [{ name: "t6", constraint: "^1.0.0" }] } },
    t6: { versions: { "2.0.0": [], "1.0.0": [] } },
    anchor: { versions: { "1.0.0": [{ name: "t6", constraint: "^1.0.0" }] } },
  });
  const res = await solveBacktracking(
    { rootName: "deep", rootVersion: "1.0.0", rootDeps: [{ name: "t1", constraint: "*" }, { name: "anchor", constraint: "^1.0.0" }] },
    fetch
  );
  for (let i = 1; i <= 6; i++) assert.equal(res.solution.get(`t${i}`), "1.0.0");
  assert.ok(res.backtracks >= 1);
});

test("stress 35: compound OR union ranges unify cleanly across transitive diamond branches", async () => {
  const fetch = makeUniverse({
    a: { versions: { "1.0.0": [{ name: "util", constraint: "^1.0.0 || ^2.0.0" }] } },
    b: { versions: { "1.0.0": [{ name: "util", constraint: ">=2.1.0 <3.0.0" }] } },
    util: { versions: { "1.5.0": [], "2.0.0": [], "2.3.0": [], "3.0.0": [] } },
  });
  const res = await solveBacktracking(
    { rootName: "or-app", rootVersion: "1.0.0", rootDeps: [{ name: "a", constraint: "^1.0.0" }, { name: "b", constraint: "^1.0.0" }] },
    fetch
  );
  assert.equal(res.solution.get("util"), "2.3.0");
});
