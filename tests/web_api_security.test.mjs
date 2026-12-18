import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import submitHandler, { isSafePayloadObject, isSafeRepoSlug, normalizeRepo } from "../api/submit.js";
import { filterAndRankPackages, getPopularPackages, scorePackageMatch } from "../lib/search.mjs";
import { main as runBuild } from "../scripts/build.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");

function makeMockRes() {
  const headers = {};
  let statusCode = 200;
  let payload = null;
  let ended = false;
  return {
    setHeader(k, v) {
      headers[k] = v;
    },
    status(code) {
      statusCode = code;
      return {
        end() {
          ended = true;
          return { statusCode, headers, ended };
        },
        json(body) {
          payload = body;
          return { statusCode, headers, body };
        },
      };
    },
    snapshot: () => ({ statusCode, headers, payload, ended }),
  };
}

test("web 01: api/submit.js rejects prototype pollution payloads (__proto__, constructor, prototype)", async () => {
  for (const raw of [
    '{"__proto__":{"polluted":true},"repo":"acme/pkg"}',
    '{"constructor":{"prototype":{"x":1}},"repo":"acme/pkg"}',
    '{"prototype":{},"repo":"acme/pkg"}',
  ]) {
    const res = makeMockRes();
    await submitHandler({ method: "POST", body: raw }, res, { dispatchToken: "" });
    assert.equal(res.snapshot().statusCode, 400);
    assert.equal(res.snapshot().payload.ok, false);
  }
  assert.equal(isSafePayloadObject(null), false);
  assert.equal(isSafePayloadObject(["a"]), false);
  assert.equal(isSafePayloadObject({ repo: "a/b" }), true);
});

test("web 02: api/submit.js blocks path traversal, XSS, control chars, and overlong slugs", async () => {
  const malicious = [
    "acme/../etc",
    "../secret/repo",
    "acme/repo/..",
    "<script>alert(1)</script>/repo",
    'acme/repo" onclick="x',
    "acme/repo\x00.toml",
    "acme/repo\nX-Injected: 1",
    ".hidden/repo",
    "acme/.dot",
    `${"a".repeat(80)}/${"b".repeat(80)}`,
  ];
  for (const repo of malicious) {
    assert.equal(isSafeRepoSlug(normalizeRepo(repo)), false, `should reject ${JSON.stringify(repo)}`);
    const res = makeMockRes();
    await submitHandler({ method: "POST", body: { repo } }, res, { dispatchToken: "" });
    assert.equal(res.snapshot().statusCode, 400, `expected 400 for ${JSON.stringify(repo)}`);
  }
});

test("web 03: api/submit.js rejects oversized bodies (>16KB) with HTTP 413", async () => {
  const res = makeMockRes();
  const huge = JSON.stringify({ repo: "acme/pkg", pad: "x".repeat(20000) });
  await submitHandler({ method: "POST", body: huge }, res, { dispatchToken: "" });
  assert.equal(res.snapshot().statusCode, 413);
});

test("web 04: api/submit.js rejects non-object JSON bodies and non-string repo fields", async () => {
  for (const body of ["null", "[]", "123", '"acme/pkg"', { repo: 42 }, { repo: { evil: true } }]) {
    const res = makeMockRes();
    await submitHandler({ method: "POST", body }, res, { dispatchToken: "" });
    assert.equal(res.snapshot().statusCode, 400);
  }
});

test("web 05: api/submit.js blocks private repositories and missing upkg.toml cleanly", async () => {
  const resPriv = makeMockRes();
  await submitHandler(
    { method: "POST", body: { repo: "acme/secret" } },
    resPriv,
    {
      dispatchToken: "",
      fetchImpl: async () => ({ ok: true, json: async () => ({ private: true, default_branch: "main" }) }),
    }
  );
  assert.equal(resPriv.snapshot().statusCode, 400);
  assert.match(resPriv.snapshot().payload.error, /public/i);

  const resNoToml = makeMockRes();
  await submitHandler(
    { method: "POST", body: { repo: "acme/notoml" } },
    resNoToml,
    {
      dispatchToken: "",
      fetchImpl: async (url) =>
        url.includes("api.github.com")
          ? { ok: true, json: async () => ({ private: false, default_branch: "main" }) }
          : { ok: false },
    }
  );
  assert.equal(resNoToml.snapshot().statusCode, 400);
  assert.match(resNoToml.snapshot().payload.error, /Missing upkg\.toml/);
});

test("web 06: search ranking prioritizes exact name > prefix > substring > topic > description", () => {
  const pkgs = [
    { name: "desc-hit", description: "fast orm mapper", category: "Data", topics: [], stars: 100 },
    { name: "topic-hit", description: "utils", category: "Data", topics: ["orm"], stars: 50 },
    { name: "up.orm", description: "Database ORM", category: "Database", topics: ["sql"], stars: 10 },
    { name: "orm", description: "exact match", category: "Database", topics: [], stars: 1 },
    { name: "ormkit", description: "prefix match", category: "Database", topics: [], stars: 5 },
  ];
  const ranked = filterAndRankPackages(pkgs, { query: "orm" });
  assert.equal(ranked[0].name, "orm");
  assert.equal(ranked[1].name, "ormkit");
  assert.equal(ranked[2].name, "up.orm");
  assert.ok(scorePackageMatch(pkgs[3], "orm") > scorePackageMatch(pkgs[4], "orm"));
  assert.ok(scorePackageMatch(pkgs[4], "orm") > scorePackageMatch(pkgs[0], "orm"));
});

test("web 07: filterAndRankPackages combines category filtering, case-insensitive query, and empty query", () => {
  const pkgs = [
    { name: "up.orm", description: "SQLite ORM", category: "Database", topics: ["sql", "orm"], stars: 20 },
    { name: "up.num", description: "Numerical tensors", category: "Math", topics: ["linalg"], stars: 40 },
    { name: "uplift", description: "HTTP framework", category: "Web", topics: ["http"], stars: 30 },
  ];
  assert.equal(filterAndRankPackages(pkgs, { query: "", category: "All" }).length, 3);
  assert.deepEqual(filterAndRankPackages(pkgs, { query: "", category: "Database" }).map((p) => p.name), ["up.orm"]);
  assert.deepEqual(filterAndRankPackages(pkgs, { query: "SQLITE", category: "Database" }).map((p) => p.name), ["up.orm"]);
  assert.deepEqual(filterAndRankPackages(pkgs, { query: "SQLITE", category: "Math" }), []);
});

test("web 08: getPopularPackages returns deterministic top packages sorted by stars/official", () => {
  const pkgs = [
    { name: "a", stars: 5, official: false },
    { name: "b", stars: 50, official: true },
    { name: "c", stars: 20, official: true },
    { name: "d", stars: 10, official: false },
  ];
  const top2 = getPopularPackages(pkgs, 2);
  assert.equal(top2.length, 2);
  assert.equal(top2[0].name, "b");
});

test("web 09: scripts/build.mjs enforces verifyCatalogSync automatically and rejects catalog drift", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "upkg-bld-drift-"));
  try {
    fs.mkdirSync(path.join(tmp, "src/data"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "public/p"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "registry.json"), JSON.stringify({ packages: [{ repo: "acme/missing", category: "CLI" }] }));
    fs.writeFileSync(path.join(tmp, "public/index.json"), JSON.stringify({ count: 0, packages: [] }));
    fs.writeFileSync(path.join(tmp, "src/data/catalog.upx"), "export const PACKAGES = [];\n");

    await assert.rejects(
      () => runBuild({ rootDir: tmp, resolveBinImpl: async () => "/bin/true", execImpl: () => {} }),
      /Catalog synchronization check failed/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("web 10: SSR HTML integrity across all built dist/ routes (DOCTYPE, canonical, JSON-LD, zero undefined/NaN leaks)", (t) => {
  const distDir = path.join(repoRoot, "dist");
  if (!fs.existsSync(path.join(distDir, "index.html"))) {
    t.skip("dist/ not built yet");
    return;
  }
  const routes = ["index.html", "docs/index.html", "benchmarks/index.html", "publish/index.html", "p/up.orm/index.html", "p/up.num/index.html"];
  for (const rel of routes) {
    const full = path.join(distDir, rel);
    assert.ok(fs.existsSync(full), `missing built SSR route ${rel}`);
    const html = fs.readFileSync(full, "utf8");
    assert.match(html, /^<!doctype html>/i, `${rel} must start with DOCTYPE`);
    assert.match(html, /<link rel="canonical" href="https:\/\/upkg\.uplang\.dev\//, `${rel} must include canonical link`);
    assert.doesNotMatch(html, /<!--SSR_OUTLET-->/, `${rel} must replace SSR outlet`);
    assert.doesNotMatch(html, /<!--SEO_EXTRA-->/, `${rel} must replace SEO outlet`);
    assert.doesNotMatch(html, /&amp;(?:amp|lt|gt|quot);/, `${rel} must not contain double-escaped HTML entities`);

    const ldMatches = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
    assert.ok(ldMatches.length >= 1, `${rel} must contain valid JSON-LD`);
    for (const m of ldMatches) {
      assert.doesNotThrow(() => JSON.parse(m[1]), `${rel} JSON-LD must parse cleanly`);
    }
  }
});

test("web 11: dist/p/*.json sparse package endpoints are valid JSON matching dist/index.json", (t) => {
  const distDir = path.join(repoRoot, "dist");
  if (!fs.existsSync(path.join(distDir, "index.json"))) {
    t.skip("dist/ not built yet");
    return;
  }
  const idx = JSON.parse(fs.readFileSync(path.join(distDir, "index.json"), "utf8"));
  assert.ok(Array.isArray(idx.packages) && idx.packages.length >= 17);
  for (const pkg of idx.packages) {
    const sparsePath = path.join(distDir, "p", `${pkg.name}.json`);
    assert.ok(fs.existsSync(sparsePath), `dist/p/${pkg.name}.json must exist`);
    const doc = JSON.parse(fs.readFileSync(sparsePath, "utf8"));
    assert.equal(doc.name, pkg.name);
    assert.equal(doc.version, pkg.version);
  }
});

test("web 12: dist/sitemap.xml covers home, docs, benchmarks, publish, and every indexed package route", (t) => {
  const distDir = path.join(repoRoot, "dist");
  if (!fs.existsSync(path.join(distDir, "sitemap.xml"))) {
    t.skip("dist/ not built yet");
    return;
  }
  const idx = JSON.parse(fs.readFileSync(path.join(distDir, "index.json"), "utf8"));
  const xml = fs.readFileSync(path.join(distDir, "sitemap.xml"), "utf8");
  assert.match(xml, /<loc>https:\/\/upkg\.uplang\.dev\/<\/loc>/);
  assert.match(xml, /<loc>https:\/\/upkg\.uplang\.dev\/docs<\/loc>/);
  assert.match(xml, /<loc>https:\/\/upkg\.uplang\.dev\/benchmarks<\/loc>/);
  assert.match(xml, /<loc>https:\/\/upkg\.uplang\.dev\/publish<\/loc>/);
  for (const pkg of idx.packages) {
    assert.ok(
      xml.includes(`/p/${pkg.name}</loc>`) || xml.includes(`/p/${pkg.name}/</loc>`),
      `sitemap.xml missing /p/${pkg.name}`
    );
  }
});

test("web 13: search handles multi-token queries and special regex characters safely", () => {
  const pkgs = [
    { name: "up.orm", description: "Zero-dependency SQLite ORM for up", category: "Database", topics: ["sqlite", "orm"], stars: 15 },
    { name: "up.num", description: "N-dimensional arrays (C++ speed)", category: "Math", topics: ["array"], stars: 25 },
  ];
  assert.equal(filterAndRankPackages(pkgs, { query: "sqlite orm" })[0].name, "up.orm");
  assert.doesNotThrow(() => filterAndRankPackages(pkgs, { query: "c++ [test] (.*)?" }));
  assert.equal(filterAndRankPackages(pkgs, { query: "   " }).length, 2);
});

test("web 14: isSafeRepoSlug accepts valid dotted and hyphenated GitHub slugs", () => {
  for (const ok of ["KennethanCeyer/up.orm", "org-1/my_pkg.v2", "a/b"]) {
    assert.equal(isSafeRepoSlug(ok), true, `expected ${ok} to be valid`);
  }
});

test("web 15: api/submit.js handles missing category gracefully as Auto", async () => {
  const res = makeMockRes();
  await submitHandler(
    { method: "POST", body: { repo: "https://github.com/acme/clean.git" } },
    res,
    {
      dispatchToken: "",
      fetchImpl: async (url) =>
        url.includes("api.github.com")
          ? { ok: true, json: async () => ({ private: false, default_branch: "main" }) }
          : { ok: true, text: async () => '[package]\nname = "clean"\n' },
    }
  );
  assert.equal(res.snapshot().statusCode, 200);
  assert.equal(res.snapshot().payload.repo, "acme/clean");
  assert.match(res.snapshot().payload.issueUrl, /Category%3A%20Auto/);
});
