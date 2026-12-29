/**
 * @fileoverview Static site build and SSR pre-rendering pipeline for `upkg.uplang.dev`.
 * Resolves the `uptrans` compiler binary, bundles `src/main.upx` into `dist/`,
 * emits SSR modules, injects structured JSON-LD/OpenGraph SEO tags per route,
 * copies sparse package JSON files, and writes `dist/sitemap.xml`.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { verifyCatalogSync } from "./verify-catalog-sync.mjs";
import { verifyEntities } from "./verify-entities.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const defaultRootDir = path.resolve(__dirname, "..");
const SITE_URL = "https://upkg.uplang.dev";

/**
 * Test whether a filesystem path exists and has executable permission bits.
 *
 * @param {string} filePath - Candidate executable path.
 * @returns {boolean} `true` if executable.
 */
export function isExecutable(filePath) {
  try {
    fs.accessSync(filePath, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate that a binary is the `uptrans` compiler rather than the unrelated UPX binary packer.
 *
 * @param {string} filePath - Path to candidate executable.
 * @returns {boolean} `true` if the binary reports `uptrans`/`emit-js`/`web` support.
 */
export function isValidUptransBinary(filePath) {
  if (!isExecutable(filePath)) return false;
  try {
    const out = execFileSync(filePath, ["--help"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5000,
    });
    if (/Ultimate Packer for eXecutables/i.test(out)) return false;
    return /\b(emit-js|uptrans|web)\b/i.test(out);
  } catch (err) {
    const combined = `${err.stdout || ""}\n${err.stderr || ""}`;
    if (/Ultimate Packer for eXecutables/i.test(combined)) return false;
    return /\b(emit-js|uptrans|web)\b/i.test(combined);
  }
}

/**
 * Determine the default prebuilt `uptrans` download URL for a platform/architecture pair.
 *
 * @param {string} [platform=process.platform] - Node OS platform identifier.
 * @param {string} [arch=process.arch] - Node CPU architecture identifier.
 * @returns {string} Download URL, or `""` when no prebuilt binary exists.
 */
export function getDefaultDownloadUrl(platform = process.platform, arch = process.arch) {
  if (process.env.UPTRANS_DOWNLOAD_URL) return process.env.UPTRANS_DOWNLOAD_URL;
  if (platform === "linux" && arch === "x64") {
    return "https://github.com/KennethanCeyer/uptrans/releases/download/v0.3.14/uptrans-linux-x86_64";
  }
  if (platform === "darwin" && arch === "arm64") {
    return "https://github.com/KennethanCeyer/uptrans/releases/download/v0.3.14/uptrans-darwin-aarch64";
  }
  return "";
}

/**
 * Locate or download a working `uptrans` binary for bundling `.upx` sources.
 *
 * @param {{cacheDir?: string, fetchImpl?: typeof fetch, candidates?: string[], platform?: string, arch?: string}} [opts={}] - Optional overrides.
 * @returns {Promise<string>} Path to a validated `uptrans` executable.
 */
export async function resolveUpxBinary(opts = {}) {
  const cacheDir = opts.cacheDir || path.join(defaultRootDir, ".cache");
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const home = os.homedir();
  const isWin = (opts.platform || process.platform) === "win32";
  const binName = isWin ? "uptrans.exe" : "uptrans";
  const candidates = (
    opts.candidates || [
      process.env.UPTRANS_BIN,
      path.join(home, ".local", "bin", binName),
      isWin && process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "up", "bin", binName) : null,
      isWin ? null : "/opt/homebrew/bin/uptrans",
      isWin ? null : "/usr/local/bin/uptrans",
      isWin ? null : "/usr/bin/uptrans",
      path.join(cacheDir, binName),
    ]
  ).filter(Boolean);

  for (const c of candidates) {
    if (isValidUptransBinary(c)) return c;
  }

  if (!opts.candidates) {
    for (const cmd of [binName]) {
      try {
        const found = execFileSync(isWin ? "where" : "which", [cmd], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split(/\r?\n/)[0].trim();
        if (found && isValidUptransBinary(found)) return found;
      } catch {}
    }
  }

  const platform = opts.platform || process.platform;
  const arch = opts.arch || process.arch;
  const downloadUrl = getDefaultDownloadUrl(platform, arch);
  if (!downloadUrl) {
    throw new Error(
      `uptrans binary not found on PATH or standard install dirs (~/.local/bin, /opt/homebrew/bin, /usr/local/bin). ` +
        `Install uptrans or set UPTRANS_BIN before building on ${platform}/${arch}.`
    );
  }

  fs.mkdirSync(cacheDir, { recursive: true });
  const target = path.join(cacheDir, "uptrans");
  console.log(`[build] downloading uptrans binary from ${downloadUrl}`);
  const resp = await fetchImpl(downloadUrl, { redirect: "follow" });
  if (!resp.ok) {
    throw new Error(`Failed to download uptrans (${resp.status} ${resp.statusText})`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  fs.writeFileSync(target, buf, { mode: 0o755 });
  fs.chmodSync(target, 0o755);
  return target;
}

/**
 * Escape special HTML attribute characters (`&`, `"`, `<`, `>`).
 *
 * @param {string} str - Raw attribute string.
 * @returns {string} HTML-escaped string.
 */
export function escapeAttr(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/**
 * Strip the trailing `— upkg` or `- upkg` brand suffix from a page title for breadcrumb labels.
 *
 * @param {string} title - Full HTML title string.
 * @returns {string} Cleaned short breadcrumb label.
 */
export function cleanBreadcrumbTitle(title) {
  return String(title || "")
    .replace(/\s*[—|\-]\s*upkg.*$/i, "")
    .trim();
}

/**
 * Build a Schema.org `BreadcrumbList` JSON-LD structure for non-root routes.
 *
 * @param {string} route - Route path (for example `"/p/up.num"` or `"/docs/resolution"`).
 * @param {string} title - Page title.
 * @returns {object | null} JSON-LD `BreadcrumbList`, or `null` for the root route.
 */
export function buildBreadcrumbs(route, title) {
  if (!route || route === "/") return null;
  const segs = route.replace(/^\/+/, "").split("/").filter(Boolean);
  if (segs.length === 0) return null;

  const items = [{ "@type": "ListItem", position: 1, name: "Home", item: `${SITE_URL}/` }];
  const sectionLabels = {
    docs: "Docs",
    benchmarks: "Benchmarks",
    publish: "Publish",
  };

  if (segs[0] === "p" && segs.length >= 2) {
    items.push({
      "@type": "ListItem",
      position: 2,
      name: cleanBreadcrumbTitle(title) || segs[1],
      item: `${SITE_URL}${route}`,
    });
  } else {
    const secName = sectionLabels[segs[0]] || cleanBreadcrumbTitle(title) || segs[0];
    items.push({
      "@type": "ListItem",
      position: 2,
      name: secName,
      item: `${SITE_URL}/${segs[0]}`,
    });
    if (segs.length >= 2) {
      items.push({
        "@type": "ListItem",
        position: 3,
        name: cleanBreadcrumbTitle(title) || segs[segs.length - 1],
        item: `${SITE_URL}${route}`,
      });
    }
  }

  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: items,
  };
}

/**
 * Inject route-specific title, meta tags, canonical URL, Schema.org JSON-LD, and SSR HTML into a template.
 *
 * @param {string} templateHtml - Base HTML template containing `<!--SEO_EXTRA-->` and `<!--SSR_OUTLET-->`.
 * @param {string} route - Route pathname.
 * @param {string} ssrHtml - Pre-rendered HTML markup.
 * @param {{title: string, description: string}} meta - Route SEO metadata.
 * @returns {string} Complete HTML document.
 */
export function injectSeo(templateHtml, route, ssrHtml, meta) {
  const canonical = `${SITE_URL}${route === "/" ? "/" : route}`;
  const authorObj = {
    "@type": "Person",
    name: "Sungmin Han",
    url: "https://www.sungmin.me",
  };
  const jsonLdList = [];
  const breadcrumb = buildBreadcrumbs(route, meta.title);
  if (breadcrumb) jsonLdList.push(breadcrumb);

  if (route === "/") {
    jsonLdList.push(
      {
        "@context": "https://schema.org",
        "@type": "WebSite",
        name: meta.title,
        description: meta.description,
        url: SITE_URL,
        inLanguage: "en",
        author: authorObj,
        potentialAction: {
          "@type": "SearchAction",
          target: `${SITE_URL}/?q={search_term_string}`,
          "query-input": "required name=search_term_string",
        },
      },
      { "@context": "https://schema.org", "@type": "SiteNavigationElement", name: "Docs", url: `${SITE_URL}/docs` },
      { "@context": "https://schema.org", "@type": "SiteNavigationElement", name: "Benchmarks", url: `${SITE_URL}/benchmarks` },
      { "@context": "https://schema.org", "@type": "SiteNavigationElement", name: "Publish", url: `${SITE_URL}/publish` },
      { "@context": "https://schema.org", "@type": "SiteNavigationElement", name: "up Language", url: "https://uplang.dev" }
    );
  } else if (route.startsWith("/p/")) {
    jsonLdList.push({
      "@context": "https://schema.org",
      "@type": "SoftwareSourceCode",
      name: meta.title,
      description: meta.description,
      url: canonical,
      programmingLanguage: "up",
      isPartOf: { "@type": "WebSite", name: "upkg", url: SITE_URL },
    });
  } else if (route.startsWith("/docs")) {
    jsonLdList.push({
      "@context": "https://schema.org",
      "@type": "TechArticle",
      headline: meta.title,
      description: meta.description,
      url: canonical,
      mainEntityOfPage: { "@type": "WebPage", "@id": canonical },
      inLanguage: "en",
      author: authorObj,
      isPartOf: { "@type": "WebSite", name: "upkg", url: SITE_URL },
    });
  } else {
    jsonLdList.push({
      "@context": "https://schema.org",
      "@type": "WebPage",
      name: meta.title,
      description: meta.description,
      url: canonical,
      inLanguage: "en",
      isPartOf: { "@type": "WebSite", name: "upkg", url: SITE_URL },
    });
  }

  const jsonLd = JSON.stringify(jsonLdList.length === 1 ? jsonLdList[0] : jsonLdList);

  let html = templateHtml;
  html = html.replace(/<title>[^<]*<\/title>/, `<title>${escapeAttr(meta.title)}</title>`);
  html = html.replace(
    /<meta name="description" content="[^"]*"\s*\/>/,
    `<meta name="description" content="${escapeAttr(meta.description)}" />`
  );
  html = html.replace(
    /<link rel="canonical" href="[^"]*"\s*\/>/,
    `<link rel="canonical" href="${escapeAttr(canonical)}" />`
  );
  html = html.replace(
    /<meta property="og:title" content="[^"]*"\s*\/>/,
    `<meta property="og:title" content="${escapeAttr(meta.title)}" />`
  );
  html = html.replace(
    /<meta property="og:description" content="[^"]*"\s*\/>/,
    `<meta property="og:description" content="${escapeAttr(meta.description)}" />`
  );
  html = html.replace(
    /<meta property="og:url" content="[^"]*"\s*\/>/,
    `<meta property="og:url" content="${escapeAttr(canonical)}" />`
  );
  html = html.replace(
    /<meta name="twitter:title" content="[^"]*"\s*\/>/,
    `<meta name="twitter:title" content="${escapeAttr(meta.title)}" />`
  );
  html = html.replace(
    /<meta name="twitter:description" content="[^"]*"\s*\/>/,
    `<meta name="twitter:description" content="${escapeAttr(meta.description)}" />`
  );
  html = html.replace(
    "<!--SEO_EXTRA-->",
    `<script type="application/ld+json">${jsonLd}</script>`
  );
  html = html.replace("<!--SSR_OUTLET-->", ssrHtml);
  return html;
}

/**
 * Format the build date in `YYYY-MM-DD`, honoring `SOURCE_DATE_EPOCH` for reproducible builds.
 *
 * @param {string | number} [epochEnv=process.env.SOURCE_DATE_EPOCH] - Optional Unix epoch seconds.
 * @returns {string} ISO calendar date (`YYYY-MM-DD`).
 */
export function getBuildDateIso(epochEnv = process.env.SOURCE_DATE_EPOCH) {
  const epoch = Number(epochEnv);
  if (Number.isFinite(epoch) && epoch > 0) {
    return new Date(epoch * 1000).toISOString().slice(0, 10);
  }
  return new Date().toISOString().slice(0, 10);
}

/**
 * Generate a `sitemap.xml` document for all pre-rendered routes.
 *
 * @param {Array<{path: string}>} routes - Route descriptors.
 * @param {string} [today=getBuildDateIso()] - ISO date string for `<lastmod>`.
 * @returns {string} XML sitemap string.
 */
export function buildSitemapXml(routes, today = getBuildDateIso()) {
  const sitemapUrls = routes
    .map((r) => {
      const loc = `${SITE_URL}${r.path === "/" ? "/" : r.path}`;
      const prio = r.path === "/" ? "1.0" : r.path.startsWith("/p/") ? "0.9" : "0.8";
      return `  <url>\n    <loc>${loc}</loc>\n    <lastmod>${today}</lastmod>\n    <priority>${prio}</priority>\n  </url>`;
    })
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${sitemapUrls}\n</urlset>\n`;
}

/**
 * Execute the full `upkg.uplang.dev` static build, SSR pre-render, and sitemap generation.
 *
 * @param {{rootDir?: string, execImpl?: typeof execFileSync, resolveBinImpl?: typeof resolveUpxBinary}} [opts={}] - Optional overrides for testing.
 * @returns {Promise<{routeCount: number}>} Build summary.
 */
export async function main(opts = {}) {
  const rootDir = opts.rootDir || defaultRootDir;
  const distDir = path.join(rootDir, "dist");
  const ssrDir = path.join(rootDir, ".ssr");
  const execImpl = opts.execImpl || execFileSync;

  if (fs.existsSync(path.join(rootDir, "registry.json")) && fs.existsSync(path.join(rootDir, "src/data/catalog.upx"))) {
    const syncReport = verifyCatalogSync({ rootDir });
    if (!syncReport.ok) {
      throw new Error(`Catalog synchronization check failed:\n  - ${syncReport.errors.join("\n  - ")}`);
    }
  }

  const upxBin = opts.resolveBinImpl ? await opts.resolveBinImpl() : await resolveUpxBinary({ cacheDir: path.join(rootDir, ".cache") });

  fs.rmSync(distDir, { recursive: true, force: true });
  fs.rmSync(ssrDir, { recursive: true, force: true });

  console.log(`[build] bundling upkg.uplang.dev with ${upxBin}`);
  execImpl(
    upxBin,
    [
      "web",
      "bundle",
      "src/main.upx",
      "-o",
      "dist",
      "--minify",
      "--sourcemap",
      "--html",
      "index.html",
      "--public-dir",
      "public",
    ],
    { cwd: rootDir, stdio: "inherit" }
  );

  const srcPDir = path.join(rootDir, "public/p");
  const dstPDir = path.join(distDir, "p");
  if (fs.existsSync(srcPDir)) {
    fs.mkdirSync(dstPDir, { recursive: true });
    const files = fs.readdirSync(srcPDir).filter((f) => f.endsWith(".json")).sort();
    for (const f of files) {
      fs.copyFileSync(path.join(srcPDir, f), path.join(dstPDir, f));
    }
  }

  console.log("[build] emitting SSR modules via uptrans emit-js");
  execImpl(upxBin, ["emit-js", "src", "-o", ".ssr"], {
    cwd: rootDir,
    stdio: "inherit",
  });

  const ssrMod = await import(`${pathToFileURL(path.join(ssrDir, "ssr.js")).href}?t=${Date.now()}`);
  const routes = ssrMod.getPrerenderRoutes();
  const baseHtml = fs.readFileSync(path.join(distDir, "index.html"), "utf8");

  for (const r of routes) {
    const rendered = ssrMod.renderRoute(r.path);
    const fullHtml = injectSeo(baseHtml, r.path, rendered, r);
    const outFile =
      r.path === "/"
        ? path.join(distDir, "index.html")
        : path.join(distDir, r.path.replace(/^\/+|\/+$/g, ""), "index.html");
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, fullHtml, "utf8");
  }

  fs.writeFileSync(path.join(distDir, "sitemap.xml"), buildSitemapXml(routes), "utf8");
  const entityReport = verifyEntities({ rootDir, checkDist: true });
  if (!entityReport.ok) {
    const details = entityReport.issues
      .map((i) => `  - ${i.file}:${i.line} [${i.kind}] ${i.token}`)
      .join("\n");
    throw new Error(`HTML entity verification failed (${entityReport.issues.length} issue(s)):\n${details}`);
  }
  console.log(
    `[build] pre-rendered ${routes.length} SSR/SEO route(s) + sparse JSON + sitemap.xml into dist/ (0 HTML entity leaks)`
  );
  return { routeCount: routes.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error("[build] fatal:", err);
    process.exit(1);
  });
}
