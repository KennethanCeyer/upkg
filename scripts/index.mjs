import fs from "node:fs";
import path from "node:path";

const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const registryPath = path.join(rootDir, "registry.json");
const publicDir = path.join(rootDir, "public");
const pkgJsonDir = path.join(publicDir, "p");
const catalogUpxPath = path.join(rootDir, "src/data/catalog.upx");

const GH_TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";

function ghHeaders(accept = "application/vnd.github+json") {
  const h = {
    Accept: accept,
    "User-Agent": "upkg-indexer/0.1.0 (+https://upkg.uplang.dev)",
  };
  if (GH_TOKEN) h.Authorization = `Bearer ${GH_TOKEN}`;
  return h;
}

async function fetchJson(url) {
  const resp = await fetch(url, { headers: ghHeaders() });
  if (!resp.ok) return null;
  return resp.json();
}

async function fetchRaw(url) {
  const resp = await fetch(url, { headers: ghHeaders("application/vnd.github.raw+json") });
  if (!resp.ok) return "";
  return resp.text();
}

function parseUpkgToml(toml) {
  const out = {
    name: "",
    version: "0.1.0",
    description: "",
    license: "",
    entry: "",
    dependencies: [],
  };
  let section = "";
  for (const rawLine of toml.split(/\r?\n/)) {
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
    } else if (section === "dependencies") {
      out.dependencies.push({ name: key, spec: val });
    }
  }
  return out;
}

function parseSemVerTag(tag) {
  const m = String(tag || "").trim().match(/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!m) return null;
  return {
    raw: String(tag).trim(),
    major: Number(m[1]),
    minor: m[2] !== undefined ? Number(m[2]) : 0,
    patch: m[3] !== undefined ? Number(m[3]) : 0,
    pre: m[4] || "",
  };
}

function cmpSemVerDesc(a, b) {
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
      return pb[i].localeCompare(pa[i]);
    }
  }
  return pb.length - pa.length;
}

function inferCategory(explicit, topics, desc) {
  if (explicit) return explicit;
  const hay = `${(topics || []).join(" ")} ${desc || ""}`.toLowerCase();
  if (hay.includes("machine-learning") || hay.includes("deep-learning") || hay.includes("autograd") || hay.includes("llm") || hay.includes("neural")) return "AI/ML";
  if (hay.includes("audio") || hay.includes("dsp") || hay.includes("synth") || hay.includes("biquad") || hay.includes("spectrogram")) return "Audio";
  if (hay.includes("graphics") || hay.includes("2d-rendering") || hay.includes("raster") || hay.includes("image") || hay.includes("canvas")) return "Graphics";
  if (hay.includes("ndarray") || hay.includes("linear-algebra") || hay.includes("numerical") || hay.includes("math") || hay.includes("calculus")) return "Math";
  if (hay.includes("web") || hay.includes("http") || hay.includes("server") || hay.includes("socket")) return "Web";
  if (hay.includes("gui") || hay.includes("ui") || hay.includes("widget")) return "GUI";
  if (hay.includes("vm") || hay.includes("bundler") || hay.includes("runtime") || hay.includes("compiler")) return "Runtime";
  if (hay.includes("p2p") || hay.includes("network") || hay.includes("tcp") || hay.includes("crypto")) return "Networking";
  if (hay.includes("cli") || hay.includes("terminal") || hay.includes("tui")) return "CLI";
  return "Tooling";
}

function sanitizePkgName(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "");
}

async function discoverTopicRepos() {
  const discovered = [];
  const data = await fetchJson(
    "https://api.github.com/search/repositories?q=topic:upkg+fork:false&sort=stars&order=desc&per_page=50"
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

async function indexRepo(entry) {
  const fullRepo = entry.repo.replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
  const [owner, repoName] = fullRepo.split("/");
  if (!owner || !repoName) return null;

  const meta = await fetchJson(`https://api.github.com/repos/${owner}/${repoName}`);
  if (!meta || meta.private) {
    console.warn(`[index] skipping unavailable repo ${fullRepo}`);
    return null;
  }

  const branch = meta.default_branch || "main";
  const tomlText = await fetchRaw(`https://raw.githubusercontent.com/${owner}/${repoName}/${branch}/upkg.toml`);
  if (!tomlText) {
    console.warn(`[index] skipping ${fullRepo}: missing upkg.toml`);
    return null;
  }
  const parsed = parseUpkgToml(tomlText);

  const rel = await fetchJson(`https://api.github.com/repos/${owner}/${repoName}/releases/latest`);
  let latestTag = rel && rel.tag_name ? rel.tag_name : "";
  const tagsResp = await fetchJson(`https://api.github.com/repos/${owner}/${repoName}/tags?per_page=100`);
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

  return {
    name: pkgName,
    version,
    versions,
    tag: latestTag || branch,
    spec,
    repo: repoHostPath,
    owner,
    repoName,
    homepage: meta.homepage || `https://github.com/${owner}/${repoName}`,
    repositoryUrl: `https://github.com/${owner}/${repoName}`,
    description,
    license,
    category,
    topics,
    stars: typeof meta.stargazer_count === "number" ? meta.stargazer_count : (meta.stargazers_count || 0),
    updatedAt: (meta.pushed_at || meta.updated_at || new Date().toISOString()).slice(0, 10),
    defaultBranch: branch,
    dependencies: parsed.dependencies,
    installCmd: `up pkg add ${pkgName}`,
    directCmd: `up pkg add ${spec}`,
  };
}

async function main() {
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

  // Optional live topic:upkg discovery (skips gracefully if rate-limited)
  try {
    const extra = await discoverTopicRepos();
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

  const indexed = [];
  for (const entry of queue) {
    try {
      const pkg = await indexRepo(entry);
      if (pkg) indexed.push(pkg);
    } catch (err) {
      console.warn(`[index] failed ${entry.repo}:`, err.message);
    }
  }

  indexed.sort((a, b) => (b.stars - a.stars) || a.name.localeCompare(b.name));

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
    generatedAt,
    count: indexed.length,
    packages: indexed,
  };
  fs.writeFileSync(path.join(publicDir, "index.json"), JSON.stringify(indexDoc, null, 2) + "\n", "utf8");

  fs.mkdirSync(path.dirname(catalogUpxPath), { recursive: true });
  const catalogSrc = `// Auto-generated by scripts/index.mjs — do not edit manually\n\nexport const CATALOG_UPDATED_AT = ${JSON.stringify(generatedAt.slice(0, 10))}\n\nexport const PACKAGES = ${JSON.stringify(indexed, null, 4)}\n\nexport func findPackage(name) {\n    for (let i = 0; i < PACKAGES.length; i = i + 1) {\n        if PACKAGES[i].name === name { return PACKAGES[i] }\n    }\n    return null\n}\n`;
  fs.writeFileSync(catalogUpxPath, catalogSrc, "utf8");

  console.log(`[index] indexed ${indexed.length} package(s) into public/index.json, public/p/*.json, and src/data/catalog.upx`);
}

main().catch((err) => {
  console.error("[index] fatal:", err);
  process.exit(1);
});
