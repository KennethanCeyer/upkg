import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ContentStore, directoryByteSize, hashBytes, hashDirectory, verifyIntegrity } from "../lib/integrity.mjs";
import {
  diffLockfiles,
  emptyLockfile,
  lockfilesEquivalent,
  parseLockfile,
  readLockfile,
  renderLockfile,
  writeLockfile,
} from "../lib/lockfile.mjs";
import { checkProject } from "../lib/operations.mjs";
import {
  canonicalRemoteBase,
  computeManifestHash,
  discoverWorkspaceMembers,
  formatTomlKey,
  inferNameFromSpec,
  isLocalPathSpec,
  isRemoteSpec,
  isWorkspaceSpec,
  parseManifest,
  parseTomlArray,
  parseTomlInlineTable,
  quoteToml,
  readManifest,
  serializeManifest,
  splitSpec,
  stripTomlComment,
  unquoteToml,
  writeManifest,
} from "../lib/manifest.mjs";

test("TOML helpers handle comments, escaping, arrays, inline tables, and canonical specs", () => {
  assert.equal(stripTomlComment('name = "foo # bar" # trailing'), 'name = "foo # bar"');
  assert.equal(stripTomlComment("name = 'a # b' # comment"), "name = 'a # b'");
  assert.equal(stripTomlComment('escaped = "a \\" # b" # end'), 'escaped = "a \\" # b"');
  assert.equal(unquoteToml('"line1\\n\\t\\"q\\\\"'), 'line1\n\t"q\\');
  assert.equal(unquoteToml("'raw'"), "raw");
  assert.equal(quoteToml('a "b"\nc'), '"a \\"b\\"\\nc"');
  assert.equal(formatTomlKey("pkg-a"), "pkg-a");
  assert.equal(formatTomlKey("pkgA>common"), '"pkgA>common"');

  assert.deepEqual(parseTomlArray('["a", "b, c", \'d\']'), ["a", "b, c", "d"]);
  assert.deepEqual(parseTomlArray("[]"), []);
  assert.deepEqual(parseTomlArray("not-array"), []);

  const tbl = parseTomlInlineTable('{ version = "^1.0.0", optional = true, workspace = false, features = ["simd", "net"] }');
  assert.deepEqual(tbl, { version: "^1.0.0", optional: true, workspace: false, features: ["simd", "net"] });
  assert.deepEqual(parseTomlInlineTable("{}"), {});
  assert.deepEqual(parseTomlInlineTable("bad"), {});

  // Canonical remote normalization
  const c1 = canonicalRemoteBase("github.com/Acme/Kit");
  const c2 = canonicalRemoteBase("https://GitHub.com/Acme/Kit.git");
  const c3 = canonicalRemoteBase("git@github.com:Acme/Kit.git");
  const c4 = canonicalRemoteBase("ssh://git@github.com/Acme/Kit.git/");
  assert.equal(c1, "github.com/Acme/Kit");
  assert.equal(c2, c1);
  assert.equal(c3, c1);
  assert.equal(c4, c1);
  assert.equal(canonicalRemoteBase("file:///tmp/myrepo.git"), "local/tmp/myrepo");
  assert.equal(canonicalRemoteBase("single"), "single");
  assert.equal(canonicalRemoteBase(""), "");

  assert.equal(isRemoteSpec("github.com/org/pkg@v1.0.0"), true);
  assert.equal(isRemoteSpec("https://example.com/a/b"), true);
  assert.equal(isRemoteSpec("git@github.com:a/b.git"), true);
  assert.equal(isRemoteSpec("./local"), false);
  assert.equal(isLocalPathSpec("../shared"), true);
  assert.equal(isLocalPathSpec("/opt/lib"), true);
  assert.equal(isWorkspaceSpec("workspace:*"), true);

  assert.deepEqual(splitSpec("git@github.com:org/pkg.git@^1.0.0"), { base: "git@github.com:org/pkg.git", ref: "^1.0.0" });
  assert.deepEqual(splitSpec("ssh://git@github.com/org/pkg@v1.0.0"), { base: "ssh://git@github.com/org/pkg", ref: "v1.0.0" });
  assert.deepEqual(splitSpec("../local"), { base: "../local", ref: "" });
  assert.deepEqual(splitSpec(""), { base: "", ref: "" });
  assert.equal(inferNameFromSpec("github.com/Acme/MyLib.git@^1.0.0"), "mylib");
  assert.equal(inferNameFromSpec(""), "");
});

test("parseManifest and serializeManifest round-trip full manifests including workspaces, overrides, inline tables, and resolution config", () => {
  const raw = [
    "[package]",
    'name = "mega-app"',
    'version = "1.2.0"',
    'edition = "2026"',
    'description = "Full-featured app"',
    'license = "Apache-2.0"',
    'homepage = "https://example.dev"',
    'repository = "https://github.com/acme/mega-app"',
    'entry = "src/main.up"',
    'up_version = ">=0.3.0"',
    "",
    "[toolchain]",
    'up = "0.3.0"',
    "",
    "[workspace]",
    "members = [",
    '  "packages/*",',
    '  "apps/cli",',
    "]",
    'exclude = ["packages/ignored"]',
    "",
    "[workspace.dependencies]",
    'shared-log = "logger@^1.0.0"',
    "",
    "[resolution]",
    'strategy = "mvs"',
    "strict_peers = true",
    "allow_prerelease = true",
    "",
    "[dependencies]",
    'uplift = { repo = "github.com/KennethanCeyer/uplift", version = "^0.1.0", features = ["http2"] }',
    'optinline = { spec = "optpkg@^1.0.0", optional = true }',
    'wsdep = { workspace = true, version = "^1.0.0" }',
    'locdep = { path = "../local-lib" }',
    "",
    "[dev]",
    'testkit = "testkit@^0.4.0"',
    "",
    "[optional]",
    'simd = "simd@^1.0.0"',
    "",
    "[peer]",
    'runtime = "^2.0.0"',
    "",
    "[build]",
    'codegen = "codegen@^0.5.0"',
    "",
    "[overrides]",
    '"pkgB>common" = "2.0.1"',
    'common = "1.2.5"',
  ].join("\n");

  const parsed = parseManifest(raw);
  assert.equal(parsed.package.name, "mega-app");
  assert.equal(parsed.package.edition, "2026");
  assert.equal(parsed.package.repository, "https://github.com/acme/mega-app");
  assert.deepEqual(parsed.toolchain, { up: "0.3.0" });
  assert.equal(parsed.resolution.strategy, "mvs");
  assert.equal(parsed.resolution.strict_peers, true);
  assert.equal(parsed.resolution.allow_prerelease, true);
  assert.deepEqual(parsed.workspace.members, ["packages/*", "apps/cli"]);
  assert.deepEqual(parsed.workspace.exclude, ["packages/ignored"]);
  assert.equal(parsed.workspace.dependencies["shared-log"], "logger@^1.0.0");
  assert.equal(parsed.dependencies.uplift, "github.com/KennethanCeyer/uplift@^0.1.0");
  assert.equal(parsed.dependencies.wsdep, "workspace:^1.0.0");
  assert.equal(parsed.dependencies.locdep, "../local-lib");
  assert.equal(parsed.optional.optinline, "optpkg@^1.0.0");
  assert.equal(parsed.optional.simd, "simd@^1.0.0");
  assert.equal(parsed.peer.runtime, "^2.0.0");
  assert.equal(parsed.build.codegen, "codegen@^0.5.0");
  assert.equal(parsed.overrides["pkgB>common"], "2.0.1");
  assert.deepEqual(parsed.meta.features.uplift, ["http2"]);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "upkg-man-test-"));
  try {
    writeManifest(tmp, parsed);
    const reread = readManifest(tmp);
    assert.equal(serializeManifest(reread), serializeManifest(parsed));
    assert.equal(computeManifestHash(reread), computeManifestHash(parsed));
    assert.equal(readManifest(path.join(tmp, "missing")), null);

    // Workspace member discovery with exclusion
    fs.mkdirSync(path.join(tmp, "packages/core"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "packages/ignored"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "apps/cli"), { recursive: true });
    writeManifest(path.join(tmp, "packages/core"), parseManifest('[package]\nname = "core"\nversion = "0.1.0"\n'));
    writeManifest(path.join(tmp, "packages/ignored"), parseManifest('[package]\nname = "ignored"\nversion = "0.1.0"\n'));
    writeManifest(path.join(tmp, "apps/cli"), parseManifest('[package]\nname = "cli"\nversion = "0.1.0"\n'));

    const members = discoverWorkspaceMembers(tmp, parsed.workspace.members, parsed.workspace.exclude);
    assert.deepEqual(members.map((m) => m.name), ["cli", "core"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ContentStore ingests, deduplicates, materializes, verifies, prunes, and cleans packages", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "upkg-cas-test-"));
  try {
    const pkgDir = path.join(tmp, "pkgA");
    fs.mkdirSync(path.join(pkgDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, "upkg.toml"), '[package]\nname = "pkgA"\nversion = "1.0.0"\n');
    fs.writeFileSync(path.join(pkgDir, "src/mod.up"), "func hello() -> int { return 42 }\n");
    // .git directory must be ignored by deterministic tree hashing
    fs.mkdirSync(path.join(pkgDir, ".git"), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, ".git/HEAD"), "ref: refs/heads/main\n");

    const h1 = hashDirectory(pkgDir);
    assert.match(h1, /^sha256:[0-9a-f]{64}$/);
    assert.equal(verifyIntegrity(pkgDir, h1).ok, true);
    assert.equal(verifyIntegrity(pkgDir, "").ok, false);
    assert.equal(verifyIntegrity(path.join(tmp, "nope"), h1).ok, false);
    assert.equal(hashDirectory(path.join(tmp, "nope")), "");
    assert.equal(directoryByteSize(path.join(tmp, "nope")), 0);
    assert.ok(directoryByteSize(pkgDir) > 0);
    assert.match(hashBytes("abc"), /^sha256:[0-9a-f]{64}$/);

    const store = new ContentStore(path.join(tmp, "cache"));
    assert.deepEqual(store.list(), []);
    assert.throws(() => store.objectPath("bad-digest"), /Invalid SHA-256/);
    assert.throws(() => store.ingestDirectory(path.join(tmp, "nope")), /missing directory/);
    assert.throws(() => store.materialize(h1, path.join(tmp, "out")), /Store object not found/);

    const ing1 = store.ingestDirectory(pkgDir);
    assert.equal(ing1.integrity, h1);
    assert.equal(ing1.deduplicated, false);
    const ing2 = store.ingestDirectory(pkgDir);
    assert.equal(ing2.deduplicated, true);

    const matDir = path.join(tmp, "materialized");
    const count = store.materialize(h1, matDir, "hardlink");
    assert.equal(count, 2);
    assert.equal(hashDirectory(matDir), h1);

    const matCopy = path.join(tmp, "materialized-copy");
    assert.equal(store.materialize(h1, matCopy, "copy"), 2);
    assert.equal(hashDirectory(matCopy), h1);

    assert.equal(store.verify().ok, true);
    assert.equal(store.list().length, 1);

    // Tamper inside store object and verify detection
    fs.writeFileSync(path.join(ing1.storePath, "src/mod.up"), "tampered!\n");
    const badVerify = store.verify();
    assert.equal(badVerify.ok, false);
    assert.equal(badVerify.corrupted.length, 1);

    const pruneKeep = store.prune([h1]);
    assert.equal(pruneKeep.kept, 1);
    assert.equal(pruneKeep.removed, 0);

    const cleaned = store.clean();
    assert.equal(cleaned.removed, 1);
    assert.equal(store.list().length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Lockfile v2/v3 parsing, round-trip rendering, and diffLockfiles track every change type", () => {
  const v2Text = [
    "# Managed by upkg.",
    "lockfile_version = 2",
    "",
    "[root]",
    'name = "demo"',
    'dependencies = ["a = github.com/org/a@v1.0.0", "b = github.com/org/b@v2.0.0"]',
    "",
    "[[package]]",
    'id = "github.com/org/a@v1.0.0"',
    'name = "a"',
    'source = "github.com/org/a"',
    'ref = "v1.0.0"',
    'version = "1.0.0"',
    'integrity = "sha256:' + "1".repeat(64) + '"',
    "direct = true",
    "dependencies = []",
    "",
    "[[package]]",
    'id = "github.com/org/b@v2.0.0"',
    'name = "b"',
    'source = "github.com/org/b"',
    'ref = "v2.0.0"',
    'version = "2.0.0"',
    "dependencies = []",
  ].join("\n");

  const prev = parseLockfile(v2Text);
  assert.equal(prev.version, 2);
  assert.equal(prev.packages.length, 2);
  assert.equal(prev.root.dependencies.a, "github.com/org/a@v1.0.0");

  const next = parseLockfile(
    renderLockfile({
      ...prev,
      manifestHash: "sha256:" + "a".repeat(64),
      strategy: "mvs",
      overrides: { a: "1.2.0" },
      root: {
        ...prev.root,
        devDependencies: { devtool: "github.com/org/devtool@v0.1.0" },
        optionalDependencies: { opt: "github.com/org/opt@v1.0.0" },
        peerDependencies: { rt: "github.com/org/rt@v1.0.0" },
        workspaceMembers: { core: "workspace:packages/core" },
      },
      packages: [
        {
          ...prev.packages[0],
          id: "github.com/org/a@v1.2.0",
          ref: "v1.2.0",
          version: "1.2.0",
          overridden: true,
        },
        {
          ...prev.packages[1],
          id: "github.com/org/b@v1.5.0",
          ref: "v1.5.0",
          version: "1.5.0",
        },
        {
          id: "github.com/org/c@v0.1.0",
          name: "c",
          source: "github.com/org/c",
          ref: "v0.1.0",
          version: "0.1.0",
          commit: "",
          integrity: "sha256:" + "2".repeat(64),
          path: "",
          scope: "prod",
          direct: false,
          overridden: false,
          optional: true,
          dependencies: {},
          optionalDependencies: { sub: "github.com/org/sub@v1.0.0" },
          peerDependencies: { rt: "github.com/org/rt@v1.0.0" },
        },
      ],
    })
  );

  assert.equal(next.version, 3);
  assert.equal(next.strategy, "mvs");
  assert.equal(next.overrides.a, "1.2.0");

  const diff = diffLockfiles(prev, next);
  assert.equal(diff.hasChanges, true);
  assert.equal(diff.upgraded.length, 1);
  assert.equal(diff.upgraded[0].to, "1.2.0");
  assert.equal(diff.downgraded.length, 1);
  assert.equal(diff.downgraded[0].to, "1.5.0");
  assert.equal(diff.added.length, 1);
  assert.equal(diff.added[0].name, "c");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "upkg-lock-test-"));
  try {
    assert.equal(readLockfile(tmp).exists, false);
    assert.equal(emptyLockfile().exists, false);
    writeLockfile(tmp, next);
    const reread = readLockfile(tmp);
    assert.equal(reread.exists, true);
    assert.equal(reread.packages.length, 3);

    // lockfilesEquivalent covers structural equality and mismatch detection
    assert.equal(lockfilesEquivalent(emptyLockfile(), reread), false);
    assert.equal(lockfilesEquivalent(reread, reread), true);
    assert.equal(lockfilesEquivalent({ ...reread, strategy: "highest" }, reread), false);
    assert.equal(lockfilesEquivalent({ ...reread, manifestHash: "sha256:" + "f".repeat(64) }, reread), false);
    assert.equal(lockfilesEquivalent({ ...reread, overrides: {} }, reread), false);
    assert.equal(lockfilesEquivalent({ ...reread, root: { ...reread.root, dependencies: {} } }, reread), false);
    assert.equal(lockfilesEquivalent({ ...reread, packages: reread.packages.slice(0, 1) }, reread), false);
    assert.equal(
      lockfilesEquivalent(
        { ...reread, packages: [{ ...reread.packages[0], version: "9.9.9" }, ...reread.packages.slice(1)] },
        reread
      ),
      false
    );
    assert.equal(
      lockfilesEquivalent(
        {
          ...reread,
          packages: [{ ...reread.packages[0], dependencies: { extra: "github.com/org/x@v1.0.0" } }, ...reread.packages.slice(1)],
        },
        reread
      ),
      false
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("up v0.5.14 [toolchain] up = '0.5.14' and Lockfile v3 interoperability", async (t) => {
  let upVer = "";
  try {
    upVer = execFileSync("up", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch {
    t.skip("up CLI not found on PATH");
    return;
  }
  if (!upVer.includes("0.5.14")) {
    t.skip(`expected up 0.5.14 on PATH, found '${upVer}'`);
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "upkg-up050-interop-"));
  try {
    const libDir = path.join(tmp, "liba");
    const appDir = path.join(tmp, "app");
    const cacheDir = path.join(tmp, "cache");
    fs.mkdirSync(path.join(libDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(appDir, "src"), { recursive: true });

    fs.writeFileSync(
      path.join(libDir, "upkg.toml"),
      '[package]\nname = "liba"\nversion = "0.5.14"\n\n[toolchain]\nup = "0.5.14"\n',
      "utf8"
    );
    fs.writeFileSync(path.join(libDir, "src/mod.up"), "export func answer() -> int { return 42 }\n", "utf8");

    fs.writeFileSync(
      path.join(appDir, "upkg.toml"),
      [
        "[package]",
        'name = "app"',
        'version = "0.1.0"',
        "",
        "[toolchain]",
        'up = "0.5.14"',
        "",
        "[dependencies]",
        'liba = "../liba"',
        "",
      ].join("\n"),
      "utf8"
    );

    // 1. up 0.5.14 resolves [toolchain] up = "0.5.14" from upkg.toml (even if UP_VERSION is set in CI)
    const cleanEnv = { ...process.env, UP_PKG_DIR: cacheDir };
    delete cleanEnv.UP_VERSION;
    const envJson = JSON.parse(
      execFileSync("up", ["env", "--json"], { cwd: appDir, encoding: "utf8", env: cleanEnv })
    );
    assert.equal(envJson.activeVersion, "0.5.14");
    assert.equal(envJson.source, "toml:upkg.toml");

    // 2. up 0.5.14 writes Lockfile v3 and verifies it frozen
    execFileSync("up", ["pkg", "install"], { cwd: appDir, env: cleanEnv });
    execFileSync("up", ["pkg", "check"], { cwd: appDir, env: cleanEnv });

    // 3. upkg CLI computes identical manifest_hash and passes offline frozen check on up 0.5.14's up.lock
    const upLock = readLockfile(appDir);
    assert.equal(upLock.version, 3);
    const parsedApp = readManifest(appDir);
    assert.equal(parsedApp.toolchain.up, "0.5.14");
    assert.equal(upLock.manifestHash, computeManifestHash(parsedApp));

    const checkRes = await checkProject(appDir, { cacheRoot: cacheDir });
    assert.equal(checkRes.lock.packages.length, 1);
    assert.equal(checkRes.wroteLockfile, false);

    // 4. Round-trip writeManifest preserves [toolchain] up = "0.5.14" and does not break up pkg check
    writeManifest(appDir, parsedApp);
    assert.match(fs.readFileSync(path.join(appDir, "upkg.toml"), "utf8"), /\[toolchain\]\nup = "0\.5\.14"/);
    execFileSync("up", ["pkg", "check"], { cwd: appDir, env: cleanEnv });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
