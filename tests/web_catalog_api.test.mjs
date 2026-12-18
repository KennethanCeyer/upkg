import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import submitHandler, { normalizeRepo } from "../api/submit.js";
import {
  filterAndRankPackages,
  getAvailableCategories,
  getPopularPackages,
  isOfficialPackage,
  scorePackageMatch,
} from "../lib/search.mjs";
import { buildPackageExample, inferCategory } from "../scripts/index.mjs";
import {
  CANONICAL_CATEGORIES,
  parseCatalogUpxPackages,
  validatePackageSchema,
  verifyCatalogSync,
} from "../scripts/verify-catalog-sync.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

test("registry.json, src/data/catalog.upx, public/index.json, and public/p/*.json are 100% synced including up.orm", () => {
  const report = verifyCatalogSync({ rootDir });
  assert.equal(report.ok, true, `Catalog sync failed:\n${report.errors.join("\n")}`);
  assert.ok(report.catalogCount >= 17, `expected >= 17 catalog packages, got ${report.catalogCount}`);
  assert.equal(report.catalogCount, report.publicRegistryCount);
  assert.equal(report.catalogCount, report.indexCount);
  assert.equal(report.catalogCount, report.perPkgCount);

  const catalogPkgs = parseCatalogUpxPackages(fs.readFileSync(path.join(rootDir, "src/data/catalog.upx"), "utf8"));
  const orm = catalogPkgs.find((p) => p.name === "up.orm");
  assert.ok(orm, "up.orm must be present in src/data/catalog.upx");
  assert.equal(orm.homepage, "https://orm.uplang.dev");
  assert.equal(orm.category, "Database");
  assert.equal(orm.installCmd, "up pkg add up.orm");
  assert.equal(orm.official, true);
  assert.ok(Array.isArray(orm.topics) && orm.topics.includes("orm") && orm.topics.includes("database"));
  assert.ok(typeof orm.example === "string" && orm.example.includes("up.orm") && orm.example.includes("@table"));
});

test("verify-catalog-sync catches missing registry entries, drift, orphans, bad schemas, and malformed catalog.upx", () => {
  assert.throws(() => parseCatalogUpxPackages("export const EMPTY = 1"), /Could not locate/);
  assert.throws(() => parseCatalogUpxPackages("export const PACKAGES = [{ \"a\": \"[\\\"unclosed\""), /Unterminated/);

  // Schema validator catches invalid object and every missing/malformed field
  assert.ok(validatePackageSchema(null, "test").length === 1);
  const badSchema = validatePackageSchema(
    {
      name: "Bad Name!",
      version: "dev",
      description: "hi",
      repo: "gitlab.com/a/b",
      homepage: "ftp://example.com",
      repositoryUrl: "http://example.com",
      category: "Nonexistent",
      installCmd: "npm i foo",
      directCmd: "curl foo",
      topics: "not-array",
      dependencies: "not-array",
      example: "",
    },
    "test"
  );
  assert.ok(badSchema.length >= 11, `expected >=11 schema errors, got ${badSchema.length}`);

  // Synthetic workspace drift tests
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "upkg-sync-test-"));
  try {
    fs.mkdirSync(path.join(tmp, "public/p"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "src/data"), { recursive: true });

    const validPkg = {
      name: "demo",
      version: "0.1.0",
      versions: ["v0.1.0"],
      tag: "v0.1.0",
      spec: "github.com/acme/demo@v0.1.0",
      repo: "github.com/acme/demo",
      owner: "acme",
      repoName: "demo",
      official: false,
      homepage: "https://demo.dev",
      repositoryUrl: "https://github.com/acme/demo",
      description: "Valid demo package for sync verification",
      license: "Apache-2.0",
      category: "Database",
      topics: ["sql"],
      stars: 1,
      updatedAt: "2026-12-18",
      defaultBranch: "main",
      dependencies: [],
      installCmd: "up pkg add demo",
      directCmd: "up pkg add github.com/acme/demo@v0.1.0",
      example: "import demo",
    };

    fs.writeFileSync(
      path.join(tmp, "registry.json"),
      JSON.stringify({
        packages: [
          { repo: "acme/demo", category: "Web" }, // intentional category mismatch
          { repo: "acme/missing-orm", category: "Database" }, // intentional missing entry
          { repo: "acme/secret", category: "Game", private: true },
        ],
      })
    );
    fs.writeFileSync(
      path.join(tmp, "public/index.json"),
      JSON.stringify({
        registry: "https://upkg.uplang.dev",
        count: 99, // intentional count mismatch
        packages: [
          { ...validPkg, version: "0.2.0" }, // intentional version drift
          { ...validPkg, name: "extra-only-in-index", installCmd: "up pkg add extra-only-in-index" },
        ],
      })
    );
    fs.writeFileSync(path.join(tmp, "public/p/demo.json"), JSON.stringify({ ...validPkg, version: "0.3.0" }));
    fs.writeFileSync(path.join(tmp, "public/p/orphan.json"), JSON.stringify(validPkg));
    fs.writeFileSync(
      path.join(tmp, "src/data/catalog.upx"),
      `export const PACKAGES = ${JSON.stringify([validPkg, { ...validPkg, name: "demo" }])}\n`
    );

    const bad = verifyCatalogSync({ rootDir: tmp });
    assert.equal(bad.ok, false);
    const joined = bad.errors.join("\n");
    assert.match(joined, /count \(99\)/);
    assert.match(joined, /duplicate or case-colliding/);
    assert.match(joined, /acme\/missing-orm.*missing from src\/data\/catalog\.upx/);
    assert.match(joined, /category mismatch for 'demo'/);
    assert.match(joined, /metadata drift between src\/data\/catalog\.upx and public\/index\.json/);
    assert.match(joined, /metadata drift between src\/data\/catalog\.upx and public\/p\/demo\.json/);
    assert.match(joined, /extra-only-in-index.*missing from src\/data\/catalog\.upx/);
    assert.match(joined, /orphan sparse JSON file public\/p\/orphan\.json/);
    assert.ok(!joined.includes("acme/secret"), "private registry entries must not fail public catalog sync");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("search ranking, category filters, and popular empty-state recommendations work deterministically", () => {
  const catalogPkgs = parseCatalogUpxPackages(fs.readFileSync(path.join(rootDir, "src/data/catalog.upx"), "utf8"));

  // Category discovery includes Database, Data, Visualization + preserves unknown custom categories
  const cats = getAvailableCategories([...catalogPkgs, { category: "Z-Custom" }]);
  assert.equal(cats[0], "All");
  assert.ok(cats.includes("Database"));
  assert.ok(cats.includes("Data"));
  assert.ok(cats.includes("Visualization"));
  assert.equal(cats[cats.length - 1], "Z-Custom");

  // Ranking puts up.orm #1 for 'orm', 'up.orm', 'database', and multi-token 'zero-gc sql'
  assert.equal(filterAndRankPackages(catalogPkgs, { query: "orm" })[0].name, "up.orm");
  assert.equal(filterAndRankPackages(catalogPkgs, { query: "up.orm" })[0].name, "up.orm");
  assert.equal(filterAndRankPackages(catalogPkgs, { query: "database" })[0].name, "up.orm");
  assert.equal(filterAndRankPackages(catalogPkgs, { query: "zero-gc sql" })[0].name, "up.orm");

  // Category filtering isolates Database -> up.orm
  const dbPkgs = filterAndRankPackages(catalogPkgs, { category: "Database" });
  assert.deepEqual(dbPkgs.map((p) => p.name), ["up.orm"]);

  // Zero-match returns empty array; popular fallback returns deterministic recommendations including up.orm
  assert.deepEqual(filterAndRankPackages(catalogPkgs, { query: "zzznonexistentpkg999" }), []);
  const popular = getPopularPackages(catalogPkgs, 6);
  assert.equal(popular.length, 6);
  assert.ok(popular.some((p) => p.name === "up.orm"));
  assert.ok(popular.some((p) => p.name === "uplift"));

  // Sort modes (stars & updated) + official vs community detection + scoring edge cases
  const synth = [
    { name: "alpha", owner: "community-user", category: "Web", stars: 10, updatedAt: "2026-12-10", description: "fast web router", topics: ["router"] },
    { name: "alpha-kit", owner: "KennethanCeyer", category: "Web", stars: 25, updatedAt: "2026-12-18", description: "official toolkit", topics: ["web"] },
    { name: "zeta", owner: "KennethanCeyer", category: "CLI", stars: 10, updatedAt: "2026-12-12", description: "cli runner", topics: [] },
  ];
  assert.equal(isOfficialPackage(null), false);
  assert.equal(isOfficialPackage(synth[0]), false);
  assert.equal(isOfficialPackage(synth[1]), true);
  assert.equal(isOfficialPackage({ official: true, owner: "anyone" }), true);
  assert.ok(scorePackageMatch(synth[0], "alpha") > scorePackageMatch(synth[1], "alpha"));
  assert.equal(filterAndRankPackages(synth, { sortBy: "stars" })[0].name, "alpha-kit");
  assert.equal(filterAndRankPackages(synth, { sortBy: "updated" })[0].name, "alpha-kit");
  assert.equal(getPopularPackages(synth, 2)[0].name, "alpha-kit");
});

test("api/submit.js supports Database/Data/Visualization categories, handles dispatch failure fallback, and normalizes repos", async () => {
  assert.equal(inferCategory("", ["postgresql", "orm"], ""), "Database");
  assert.equal(inferCategory("", [], "tabular dataframe"), "Data");
  assert.equal(inferCategory("", ["plotting"], ""), "Visualization");
  assert.match(buildPackageExample("my.pkg"), /import my\.pkg/);
  assert.equal(buildPackageExample("my.pkg", { example: "  custom()  " }), "custom()");

  assert.equal(normalizeRepo("  https://github.com/KennethanCeyer/up.orm.git/ "), "KennethanCeyer/up.orm");

  const makeRes = () => {
    const headers = {};
    const state = { status: 0, body: null, ended: false };
    return {
      headers,
      state,
      setHeader(k, v) {
        headers[k] = v;
      },
      status(code) {
        state.status = code;
        return {
          end() {
            state.ended = true;
            return state;
          },
          json(b) {
            state.body = b;
            return state;
          },
        };
      },
    };
  };

  for (const cat of ["Database", "Data", "Visualization", "Game"]) {
    assert.ok(CANONICAL_CATEGORIES.has(cat));
    const res = makeRes();
    await submitHandler(
      { method: "POST", body: { repo: "KennethanCeyer/up.orm", category: cat } },
      res,
      {
        dispatchToken: "tok-fail-dispatch",
        fetchImpl: async (url) => {
          if (url.includes("/dispatches")) return { ok: false, status: 403 };
          if (url.includes("/repos/")) return { ok: true, json: async () => ({ private: false, default_branch: "main" }) };
          return { ok: true, text: async () => '[package]\nname = "up.orm"\nversion = "0.1.0"\n' };
        },
      }
    );
    assert.equal(res.state.status, 200);
    assert.equal(res.state.body.ok, true);
    assert.equal(res.state.body.queued, false);
    assert.match(res.state.body.issueUrl, /up\.orm/);
  }
});

test("SSR build artifacts include up.orm route, accessibility hooks, search parity, and sitemap entry", async (t) => {
  const distDir = path.join(rootDir, "dist");
  if (!fs.existsSync(path.join(distDir, "index.html"))) {
    t.skip("dist/ not built yet; run `npm run build` to verify SSR artifacts");
    return;
  }

  const indexHtml = fs.readFileSync(path.join(distDir, "index.html"), "utf8");
  assert.match(indexHtml, /class="wu-skip-link/);
  assert.match(indexHtml, /id="main-content"/);
  assert.match(indexHtml, /up\.orm/);
  assert.match(indexHtml, />Database</);

  const ormHtmlPath = path.join(distDir, "p/up.orm/index.html");
  assert.ok(fs.existsSync(ormHtmlPath), "dist/p/up.orm/index.html must exist");
  const ormHtml = fs.readFileSync(ormHtmlPath, "utf8");
  assert.match(ormHtml, /up\.orm/);
  assert.match(ormHtml, /orm\.uplang\.dev/);
  assert.match(ormHtml, /up pkg add up\.orm/);
  assert.match(ormHtml, /Database/);
  assert.match(ormHtml, /Official/);
  assert.match(ormHtml, /Quick Start/);
  assert.match(ormHtml, /Dependency Tree/);
  assert.match(ormHtml, /Version History/);
  assert.match(ormHtml, /"SoftwareSourceCode"/);
  assert.match(ormHtml, /"BreadcrumbList"/);

  assert.ok(fs.existsSync(path.join(distDir, "p/up.orm.json")), "dist/p/up.orm.json must exist");
  const sitemap = fs.readFileSync(path.join(distDir, "sitemap.xml"), "utf8");
  assert.match(sitemap, /https:\/\/upkg\.uplang\.dev\/p\/up\.orm\//);

  // Verify compiled .ssr/utils/search.js matches lib/search.mjs
  const ssrSearchPath = path.join(rootDir, ".ssr/utils/search.js");
  if (fs.existsSync(ssrSearchPath)) {
    const ssrSearch = await import(`${pathToFileURL(ssrSearchPath).href}?t=${Date.now()}`);
    const catalogPkgs = parseCatalogUpxPackages(fs.readFileSync(path.join(rootDir, "src/data/catalog.upx"), "utf8"));
    const fromLib = filterAndRankPackages(catalogPkgs, { query: "orm" }).map((p) => p.name);
    const fromSsr = ssrSearch.filterAndRankPackages(catalogPkgs, "orm", "All", "name").map((p) => p.name);
    assert.deepEqual(fromSsr, fromLib);
  }

  // Verify global.css accessibility guarantees
  const css = fs.readFileSync(path.join(rootDir, "src/styles/global.css"), "utf8");
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.match(css, /\.skip-to-content/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /min-height:\s*44px/);
});
