import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "dist");
const ssrDir = path.join(rootDir, ".ssr");
const cacheDir = path.join(rootDir, ".cache");
const SITE_URL = "https://upkg.uplang.dev";

function isExecutable(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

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

export function getDefaultDownloadUrl(platform = process.platform, arch = process.arch) {
  if (process.env.UPTRANS_DOWNLOAD_URL) return process.env.UPTRANS_DOWNLOAD_URL;
  if (process.env.UPX_DOWNLOAD_URL) return process.env.UPX_DOWNLOAD_URL;
  if (platform === "linux" && arch === "x64") {
    return "https://github.com/KennethanCeyer/uptrans/releases/download/v0.1.0/uptrans-linux-x86_64";
  }
  return "";
}

export async function resolveUpxBinary() {
  const home = os.homedir();
  const candidates = [
    process.env.UPX_BIN,
    process.env.UPTRANS_BIN,
    path.join(home, ".local/bin/uptrans"),
    path.join(home, ".local/bin/upx"),
    "/opt/homebrew/bin/uptrans",
    "/opt/homebrew/bin/upx",
    "/usr/local/bin/uptrans",
    "/usr/local/bin/upx",
    "/usr/bin/uptrans",
    "/usr/bin/upx",
    path.join(cacheDir, "uptrans"),
    path.join(cacheDir, "upx"),
  ].filter(Boolean);

  for (const c of candidates) {
    if (isValidUptransBinary(c)) return c;
  }

  for (const cmd of ["uptrans", "upx"]) {
    try {
      const found = execFileSync("which", [cmd], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (found && isValidUptransBinary(found)) return found;
    } catch {}
  }

  const downloadUrl = getDefaultDownloadUrl(process.platform, process.arch);
  if (!downloadUrl) {
    throw new Error(
      `uptrans/upx binary not found on PATH or standard install dirs (~/.local/bin, /opt/homebrew/bin, /usr/local/bin). ` +
        `Install uptrans or set UPX_BIN / UPTRANS_BIN before building on ${process.platform}/${process.arch}.`
    );
  }

  fs.mkdirSync(cacheDir, { recursive: true });
  const target = path.join(cacheDir, "uptrans");
  console.log(`[build] downloading uptrans binary from ${downloadUrl}`);
  const resp = await fetch(downloadUrl, { redirect: "follow" });
  if (!resp.ok) {
    throw new Error(`Failed to download uptrans (${resp.status} ${resp.statusText})`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  fs.writeFileSync(target, buf, { mode: 0o755 });
  fs.chmodSync(target, 0o755);
  return target;
}

export function escapeAttr(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function cleanBreadcrumbTitle(title) {
  return String(title || "")
    .replace(/\s*[—|\-]\s*upkg.*$/i, "")
    .trim();
}

export function buildBreadcrumbs(route, title) {
  if (!route || route === "/") return null;
  const segs = route.replace(/^\/+/, "").split("/").filter(Boolean);
  if (segs.length === 0) return null;

  const items = [{ "@type": "ListItem", position: 1, name: "Home", item: `${SITE_URL}/` }];
  const sectionLabels = {
    docs: "Docs",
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

function getBuildDateIso() {
  const epoch = Number(process.env.SOURCE_DATE_EPOCH);
  if (Number.isFinite(epoch) && epoch > 0) {
    return new Date(epoch * 1000).toISOString().slice(0, 10);
  }
  return new Date().toISOString().slice(0, 10);
}

export async function main() {
  const upxBin = await resolveUpxBinary();
  fs.rmSync(distDir, { recursive: true, force: true });
  fs.rmSync(ssrDir, { recursive: true, force: true });

  console.log(`[build] bundling upkg.uplang.dev with ${upxBin}`);
  execFileSync(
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
      "--no-check",
    ],
    { cwd: rootDir, stdio: "inherit" }
  );

  // Copy nested public/p/*.json into dist/p/ so static sparse index endpoints are served directly
  const srcPDir = path.join(rootDir, "public/p");
  const dstPDir = path.join(distDir, "p");
  if (fs.existsSync(srcPDir)) {
    fs.mkdirSync(dstPDir, { recursive: true });
    const files = fs.readdirSync(srcPDir).filter((f) => f.endsWith(".json")).sort();
    for (const f of files) {
      fs.copyFileSync(path.join(srcPDir, f), path.join(dstPDir, f));
    }
  }

  console.log("[build] emitting SSR modules via upx emit-js");
  execFileSync(upxBin, ["emit-js", "src", "-o", ".ssr", "--no-check"], {
    cwd: rootDir,
    stdio: "inherit",
  });

  const ssrMod = await import(pathToFileURL(path.join(ssrDir, "ssr.js")).href);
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

  const today = getBuildDateIso();
  const sitemapUrls = routes
    .map((r) => {
      const loc = `${SITE_URL}${r.path === "/" ? "/" : r.path}`;
      const prio = r.path === "/" ? "1.0" : r.path.startsWith("/p/") ? "0.9" : "0.8";
      return `  <url>\n    <loc>${loc}</loc>\n    <lastmod>${today}</lastmod>\n    <priority>${prio}</priority>\n  </url>`;
    })
    .join("\n");
  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${sitemapUrls}\n</urlset>\n`;
  fs.writeFileSync(path.join(distDir, "sitemap.xml"), sitemap, "utf8");

  console.log(`[build] pre-rendered ${routes.length} SSR/SEO route(s) + sparse JSON + sitemap.xml into dist/`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error("[build] fatal:", err);
    process.exit(1);
  });
}
