/**
 * @fileoverview Sparse GitHub package indexer for `upkg.uplang.dev`.
 * Reads `registry.json` and optional `topic:upkg` discovery results, fetches each repository's
 * `upkg.toml`, releases, and SemVer Git tags, and emits `public/index.json`, `public/p/<name>.json`,
 * and `src/data/catalog.upx` with deterministic ASCII ordering and APFS case-collision protection.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const defaultRootDir = path.resolve(__dirname, "..");

/**
 * Build standard GitHub API request headers with optional bearer authentication.
 *
 * @param {string} [accept="application/vnd.github+json"] - HTTP Accept media type.
 * @param {string} [token] - Optional GitHub token override.
 * @returns {Record<string, string>} Request headers object.
 */
export function ghHeaders(accept = "application/vnd.github+json", token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "") {
  const h = {
    Accept: accept,
    "User-Agent": "upkg-indexer/0.3.0 (+https://upkg.uplang.dev)",
  };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

/**
 * Fetch and parse a JSON payload from GitHub API.
 *
 * @param {string} url - Endpoint URL.
 * @param {typeof fetch} [fetchImpl=globalThis.fetch] - Fetch implementation.
 * @returns {Promise<object | null>} Parsed JSON body, or `null` on non-OK response.
 */
export async function fetchJson(url, fetchImpl = globalThis.fetch) {
  const resp = await fetchImpl(url, { headers: ghHeaders() });
  if (!resp.ok) return null;
  return resp.json();
}

/**
 * Fetch raw UTF-8 text from GitHub raw content endpoints.
 *
 * @param {string} url - Raw file URL.
 * @param {typeof fetch} [fetchImpl=globalThis.fetch] - Fetch implementation.
 * @returns {Promise<string>} File contents, or `""` on non-OK response.
 */
export async function fetchRaw(url, fetchImpl = globalThis.fetch, retries = 3) {
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const resp = await fetchImpl(url, { headers: ghHeaders("application/vnd.github.raw+json") });
      if (resp.ok) return resp.text();
      if (resp.status === 404) return "";
      if (attempt + 1 < retries && (resp.status === 429 || resp.status >= 500)) {
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
        continue;
      }
      return "";
    } catch {
      if (attempt + 1 < retries) {
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
        continue;
      }
      return "";
    }
  }
  return "";
}

/**
 * Deterministic locale-independent ASCII string comparator.
 *
 * @param {string} a - First string.
 * @param {string} b - Second string.
 * @returns {number} `-1`, `0`, or `1`.
 */
export function asciiCmp(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Parse minimal metadata, `[toolchain]` pins, and direct `[dependencies]` from a package's `upkg.toml`.
 *
 * @param {string} toml - Raw `upkg.toml` contents.
 * @returns {{name: string, version: string, description: string, license: string, entry: string, upVersion: string, toolchain: Record<string, string>, dependencies: Array<{name: string, spec: string}>}}
 *   Parsed manifest summary.
 */
export function parseUpkgToml(toml) {
  const out = {
    name: "",
    version: "0.1.0",
    description: "",
    license: "",
    entry: "",
    upVersion: "",
    toolchain: {},
    dependencies: [],
  };
  let section = "";
  for (const rawLine of String(toml || "").split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      section = line.slice(1, -1).trim();
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    let key = line.slice(0, eq).trim();
    if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
      key = key.slice(1, -1);
    }
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (section === "package") {
      if (key === "name") out.name = val;
      else if (key === "version") out.version = val;
      else if (key === "description") out.description = val;
      else if (key === "license") out.license = val;
      else if (key === "entry") out.entry = val;
      else if (key === "up_version") out.upVersion = val;
    } else if (section === "toolchain") {
      out.toolchain[key] = val;
      if (key === "up" && val) out.upVersion = val;
    } else if (section === "dependencies") {
      out.dependencies.push({ name: key, spec: val });
    }
  }
  return out;
}

/**
 * Parse a Git tag string into a SemVer 2.0.0 record.
 *
 * @param {string} tag - Raw Git tag (such as `"v1.2.3-rc.1"`).
 * @returns {{raw: string, major: number, minor: number, patch: number, pre: string} | null}
 *   Parsed SemVer tag or `null` if non-SemVer.
 */
export function parseSemVerTag(tag) {
  const m = String(tag || "")
    .trim()
    .match(/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!m) return null;
  return {
    raw: String(tag).trim(),
    major: Number(m[1]),
    minor: m[2] !== undefined ? Number(m[2]) : 0,
    patch: m[3] !== undefined ? Number(m[3]) : 0,
    pre: m[4] || "",
  };
}

/**
 * Compare two parsed SemVer tags in descending precedence order (newest first) using ASCII ordering.
 *
 * @param {{major: number, minor: number, patch: number, pre: string}} a - First parsed tag.
 * @param {{major: number, minor: number, patch: number, pre: string}} b - Second parsed tag.
 * @returns {number} Negative if `a > b`, positive if `a < b`, or `0`.
 */
export function cmpSemVerDesc(a, b) {
  if (a.major !== b.major) return b.major - a.major;
  if (a.minor !== b.minor) return b.minor - a.minor;
  if (a.patch !== b.patch) return b.patch - a.patch;
  if (a.pre === b.pre) return 0;
  if (!a.pre) return -1;
  if (!b.pre) return 1;
  const pa = a.pre.split(".");
  const pb = b.pre.split(".");
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const na = /^\d+$/.test(pa[i]) ? Number(pa[i]) : null;
    const nb = /^\d+$/.test(pb[i]) ? Number(pb[i]) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return nb - na;
    } else if (na !== null) {
      return 1;
    } else if (nb !== null) {
      return -1;
    } else if (pa[i] !== pb[i]) {
      return asciiCmp(pb[i], pa[i]);
    }
  }
  return pb.length - pa.length;
}

/**
 * Infer a canonical `upkg` registry category from an explicit override, GitHub topics, and description.
 *
 * @param {string} explicit - Explicit category from `registry.json` if set.
 * @param {string[]} topics - GitHub repository topic tags.
 * @param {string} desc - Package description text.
 * @returns {string} Resolved category label.
 */
export function inferCategory(explicit, topics, desc) {
  if (explicit) return explicit;
  const hay = `${(topics || []).join(" ")} ${desc || ""}`.toLowerCase();
  if (/(?:machine-learning|deep-learning|autograd|\bllm\b|neural)/.test(hay)) return "AI/ML";
  if (/(?:audio|\bdsp\b|synth|biquad|spectrogram)/.test(hay)) return "Audio";
  if (/(?:\borm\b|database|postgresql|sqlite|mysql|migrations|\bsql\b)/.test(hay)) return "Database";
  if (/(?:dataframe|tabular|parquet|csv\/json|jsonl)/.test(hay)) return "Data";
  if (/(?:visualization|chart|plot|plotting)/.test(hay)) return "Visualization";
  if (/(?:game-engine|\becs\b|pathfinding|tilemap|replay)/.test(hay)) return "Game";
  if (/(?:graphics|2d-rendering|raster|image|canvas)/.test(hay)) return "Graphics";
  if (/(?:ndarray|linear-algebra|numerical|\bmath\b|calculus)/.test(hay)) return "Math";
  if (/(?:\bweb\b|\bhttp\b|server|socket)/.test(hay)) return "Web";
  if (/(?:\bgui\b|\bui\b|widget)/.test(hay)) return "GUI";
  if (/(?:\bvm\b|bundler|runtime|compiler)/.test(hay)) return "Runtime";
  if (/(?:\bp2p\b|network|\btcp\b|crypto)/.test(hay)) return "Networking";
  if (/(?:\bcli\b|terminal|\btui\b)/.test(hay)) return "CLI";
  return "Tooling";
}

/**
 * Build a concise quick-start `.up` usage snippet for an indexed package.
 *
 * @param {string} pkgName - Canonical lowercase package name.
 * @param {{example?: string}} [entry={}] - Optional registry entry with custom example override.
 * @returns {string} Valid `.up` starter snippet.
 */
export function buildPackageExample(pkgName, entry = {}) {
  if (entry && typeof entry.example === "string" && entry.example.trim()) {
    return entry.example.trim();
  }
  return `import ${pkgName}\n\nfunc main() {\n    // Add ${pkgName} with: up pkg add ${pkgName}\n    println("${pkgName} ready")\n}`;
}

/**
 * Sanitize and case-fold a package name to prevent filesystem and APFS case-insensitive collisions.
 *
 * @param {string} name - Raw package name.
 * @returns {string} Sanitized lowercase package identifier.
 */
export function sanitizePkgName(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "");
}

/**
 * Deduplicate indexed packages by case-folded canonical name and sort by stars descending then ASCII name.
 *
 * @param {Array<{name: string, stars: number}>} packages - Raw indexed package list.
 * @returns {Array<{name: string, stars: number}>} Deduplicated and deterministically sorted packages.
 */
export function dedupeAndSortPackages(packages) {
  const byName = new Map();
  for (const pkg of packages) {
    const canonical = sanitizePkgName(pkg && pkg.name);
    if (!canonical) continue;
    if (!byName.has(canonical)) {
      byName.set(canonical, { ...pkg, name: canonical });
    }
  }
  const result = Array.from(byName.values());
  result.sort((a, b) => (b.stars - a.stars) || asciiCmp(a.name, b.name));
  return result;
}

/**
 * Discover public, non-archived GitHub repositories tagged with `topic:upkg`.
 *
 * @param {typeof fetch} [fetchImpl=globalThis.fetch] - Fetch implementation.
 * @returns {Promise<Array<{repo: string, category: string}>>} Discovered repository entries.
 */
export async function discoverTopicRepos(fetchImpl = globalThis.fetch) {
  const discovered = [];
  const data = await fetchJson(
    "https://api.github.com/search/repositories?q=topic:upkg+fork:false&sort=stars&order=desc&per_page=50",
    fetchImpl
  );
  if (data && Array.isArray(data.items)) {
    for (const item of data.items) {
      if (item.full_name && !item.archived && !item.private) {
        discovered.push({ repo: item.full_name, category: "" });
      }
    }
  }
  return discovered;
}

/**
 * Index a single GitHub repository by fetching metadata, `upkg.toml`, releases, and SemVer tags.
 *
 * @param {{repo: string, category?: string}} entry - Registry entry.
 * @param {typeof fetch} [fetchImpl=globalThis.fetch] - Fetch implementation.
 * @returns {Promise<object | null>} Indexed package descriptor, or `null` if unavailable or missing `upkg.toml`.
 */
export async function indexRepo(entry, fetchImpl = globalThis.fetch) {
  const fullRepo = entry.repo.replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
  const [owner, repoName] = fullRepo.split("/");
  if (!owner || !repoName) return null;

  const meta = await fetchJson(`https://api.github.com/repos/${owner}/${repoName}`, fetchImpl);
  if (!meta || meta.private) {
    console.warn(`[index] skipping unavailable repo ${fullRepo}`);
    return null;
  }

  const branch = meta.default_branch || "main";
  let tomlText = await fetchRaw(`https://raw.githubusercontent.com/${owner}/${repoName}/${branch}/upkg.toml`, fetchImpl);
  if (!tomlText) {
    tomlText = await fetchRaw(`https://api.github.com/repos/${owner}/${repoName}/contents/upkg.toml?ref=${encodeURIComponent(branch)}`, fetchImpl);
  }
  if (!tomlText) {
    console.warn(`[index] skipping ${fullRepo}: missing upkg.toml`);
    return null;
  }
  const parsed = parseUpkgToml(tomlText);

  const rel = await fetchJson(`https://api.github.com/repos/${owner}/${repoName}/releases/latest`, fetchImpl);
  let latestTag = rel && rel.tag_name ? rel.tag_name : "";
  const tagsResp = await fetchJson(`https://api.github.com/repos/${owner}/${repoName}/tags?per_page=100`, fetchImpl);
  const parsedTags = [];
  const seenTag = new Set();
  if (Array.isArray(tagsResp)) {
    for (const t of tagsResp) {
      if (!t || !t.name || seenTag.has(t.name)) continue;
      const sv = parseSemVerTag(t.name);
      if (sv) {
        seenTag.add(t.name);
        parsedTags.push(sv);
      }
    }
  }
  if (latestTag && !seenTag.has(latestTag)) {
    const sv = parseSemVerTag(latestTag);
    if (sv) {
      seenTag.add(latestTag);
      parsedTags.push(sv);
    }
  }
  parsedTags.sort(cmpSemVerDesc);
  const versions = parsedTags.map((sv) => sv.raw);
  if (!latestTag) {
    const stable = parsedTags.find((sv) => !sv.pre);
    if (stable) {
      latestTag = stable.raw;
    } else if (versions.length > 0) {
      latestTag = versions[0];
    } else if (Array.isArray(tagsResp) && tagsResp.length > 0 && tagsResp[0].name) {
      latestTag = tagsResp[0].name;
    }
  }

  const pkgName = sanitizePkgName(parsed.name || repoName);
  const version = parsed.version || (latestTag ? latestTag.replace(/^v/, "") : "0.1.0");
  const repoHostPath = `github.com/${owner}/${repoName}`;
  const spec = latestTag ? `${repoHostPath}@${latestTag}` : repoHostPath;
  const description = parsed.description || meta.description || "";
  const license = parsed.license || (meta.license && meta.license.spdx_id) || "Apache-2.0";
  const topics = Array.isArray(meta.topics) ? meta.topics : [];
  const category = inferCategory(entry.category, topics, description);

  const toolchain = Object.keys(parsed.toolchain || {}).length > 0 ? parsed.toolchain : undefined;
  const upVersion = parsed.upVersion || "";
  const official = owner.toLowerCase() === "kennethanceyer";
  const example = buildPackageExample(pkgName, entry);

  return {
    name: pkgName,
    version,
    versions,
    tag: latestTag || branch,
    spec,
    repo: repoHostPath,
    owner,
    repoName,
    official,
    homepage: meta.homepage || `https://github.com/${owner}/${repoName}`,
    repositoryUrl: `https://github.com/${owner}/${repoName}`,
    description,
    license,
    category,
    topics,
    stars: typeof meta.stargazer_count === "number" ? meta.stargazer_count : (meta.stargazers_count || 0),
    updatedAt: (meta.pushed_at || meta.updated_at || new Date().toISOString()).slice(0, 10),
    defaultBranch: branch,
    ...(upVersion ? { upVersion } : {}),
    ...(toolchain ? { toolchain } : {}),
    dependencies: parsed.dependencies,
    installCmd: `up pkg add ${pkgName}`,
    directCmd: `up pkg add ${spec}`,
    example,
  };
}

/**
 * Run the full indexing pipeline and write `public/index.json`, `public/p/*.json`, and `src/data/catalog.upx`.
 *
 * @param {{rootDir?: string, fetchImpl?: typeof fetch}} [opts={}] - Optional overrides for directory and fetch.
 * @returns {Promise<{count: number, packages: object[]}>} Indexing summary.
 */
export async function main(opts = {}) {
  const rootDir = opts.rootDir || defaultRootDir;
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const registryPath = path.join(rootDir, "registry.json");
  const publicDir = path.join(rootDir, "public");
  const pkgJsonDir = path.join(publicDir, "p");
  const catalogUpxPath = path.join(rootDir, "src/data/catalog.upx");

  const reg = JSON.parse(fs.readFileSync(registryPath, "utf8"));
  const seen = new Set();
  const queue = [];

  for (const item of reg.packages || []) {
    const key = item.repo.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      queue.push(item);
    }
  }

  try {
    const extra = await discoverTopicRepos(fetchImpl);
    for (const item of extra) {
      const key = item.repo.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        queue.push(item);
      }
    }
  } catch (err) {
    console.warn("[index] topic discovery skipped:", err.message);
  }

  const rawIndexed = [];
  for (const entry of queue) {
    try {
      const pkg = await indexRepo(entry, fetchImpl);
      if (pkg) rawIndexed.push(pkg);
    } catch (err) {
      console.warn(`[index] failed ${entry.repo}:`, err.message);
    }
  }

  const indexed = dedupeAndSortPackages(rawIndexed);

  fs.mkdirSync(pkgJsonDir, { recursive: true });
  for (const existing of fs.readdirSync(pkgJsonDir)) {
    if (existing.endsWith(".json")) {
      fs.unlinkSync(path.join(pkgJsonDir, existing));
    }
  }

  const generatedAt = new Date().toISOString();
  for (const pkg of indexed) {
    fs.writeFileSync(
      path.join(pkgJsonDir, `${pkg.name}.json`),
      JSON.stringify({ ...pkg, indexedAt: generatedAt }, null, 2) + "\n",
      "utf8"
    );
  }

  const indexDoc = {
    registry: "https://upkg.uplang.dev",
    upToolchain: "0.5.16",
    generatedAt,
    count: indexed.length,
    packages: indexed,
  };
  fs.writeFileSync(path.join(publicDir, "index.json"), JSON.stringify(indexDoc, null, 2) + "\n", "utf8");

  fs.mkdirSync(path.dirname(catalogUpxPath), { recursive: true });
  const catalogSrc = `// Auto-generated by scripts/index.mjs — do not edit manually\n\nexport const CATALOG_UPDATED_AT = ${JSON.stringify(generatedAt.slice(0, 10))}\n\nexport const PACKAGES = ${JSON.stringify(indexed, null, 4)}\n\nexport func findPackage(name) {\n    for (let i = 0; i < PACKAGES.length; i += 1) {\n        if PACKAGES[i].name === name { return PACKAGES[i] }\n    }\n    return null\n}\n`;
  fs.writeFileSync(catalogUpxPath, catalogSrc, "utf8");

  console.log(`[index] indexed ${indexed.length} package(s) into public/index.json, public/p/*.json, and src/data/catalog.upx`);
  return { count: indexed.length, packages: indexed };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error("[index] fatal:", err);
    process.exit(1);
  });
}
