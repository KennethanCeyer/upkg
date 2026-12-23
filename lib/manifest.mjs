/**
 * @fileoverview Parser, canonicalizer, validator, and serializer for `upkg.toml` manifests.
 * Supports `[package]`, `[toolchain]`, `[features]`, `[dependencies]`, `[dev]`, `[dev-dependencies]`,
 * `[optional]`, `[peer]`, `[build]`, `[overrides]`, `[workspace]`, `[workspace.dependencies]`,
 * and `[resolution]`, including nested inline tables, multiline strings, scoped override paths
 * (`parent>child`), workspace protocols (`workspace:*`, `workspace:^`, `workspace:~`),
 * feature flags, and canonical repository URL deduplication.
 */

import fs from "node:fs";
import path from "node:path";

import { hashBytes } from "./integrity.mjs";
import { asciiCompare } from "./semver.mjs";
import {
  canonicalRemoteBase,
  inferNameFromSpec,
  isLocalPathSpec,
  isRemoteSpec,
  isWorkspaceSpec,
  splitSpec,
} from "./spec.mjs";
import {
  collectMultilineValue,
  extractLeadingComments,
  findUnquotedEquals,
  formatTomlKey,
  parseTomlArray,
  parseTomlInlineTable,
  parseTomlValue,
  quoteToml,
  stripTomlComment,
  unquoteToml,
} from "./toml.mjs";

export {
  canonicalRemoteBase,
  formatTomlKey,
  inferNameFromSpec,
  isLocalPathSpec,
  isRemoteSpec,
  isWorkspaceSpec,
  parseTomlArray,
  parseTomlInlineTable,
  parseTomlValue,
  quoteToml,
  splitSpec,
  stripTomlComment,
  unquoteToml,
};

/**
 * Normalize a manifest dependency value (string or inline table) into a canonical spec descriptor.
 *
 * @param {string} name - Dependency alias key from the manifest.
 * @param {string | Record<string, unknown>} rawValue - Raw string or parsed inline table.
 * @returns {{spec: string, optional: boolean, workspace: boolean, features: string[], defaultFeatures: boolean}}
 *   Normalized dependency descriptor.
 */
function normalizeDepEntry(name, rawValue) {
  if (typeof rawValue === "string") {
    return {
      spec: rawValue.trim(),
      optional: false,
      workspace: isWorkspaceSpec(rawValue),
      features: [],
      defaultFeatures: true,
    };
  }
  const optional = Boolean(rawValue.optional);
  const features = Array.isArray(rawValue.features) ? rawValue.features.map(String) : [];
  const defaultFeatures =
    rawValue["default-features"] !== false && rawValue.default_features !== false;
  if (rawValue.workspace === true) {
    const ver = typeof rawValue.version === "string" && rawValue.version ? rawValue.version : "*";
    return { spec: `workspace:${ver}`, optional, workspace: true, features, defaultFeatures };
  }
  if (typeof rawValue.path === "string" && rawValue.path) {
    return { spec: rawValue.path, optional, workspace: false, features, defaultFeatures };
  }
  if (typeof rawValue.spec === "string" && rawValue.spec) {
    return { spec: rawValue.spec, optional, workspace: isWorkspaceSpec(rawValue.spec), features, defaultFeatures };
  }
  const repo = typeof rawValue.repo === "string" && rawValue.repo ? rawValue.repo : name;
  const ver = typeof rawValue.version === "string" && rawValue.version ? rawValue.version : "";
  const spec = ver ? `${repo}@${ver}` : repo;
  return { spec, optional, workspace: false, features, defaultFeatures };
}

/**
 * Create a fresh default manifest skeleton before populating parsed sections.
 *
 * @param {string[]} leadingComments - Leading `#` header comment lines.
 * @returns {object} Empty structured manifest object.
 */
function createEmptyManifest(leadingComments) {
  return {
    package: {
      name: "",
      version: "0.1.0",
      edition: "",
      description: "",
      license: "",
      homepage: "",
      repository: "",
      entry: "",
      up_version: "",
    },
    toolchain: {},
    features: {},
    dependencies: {},
    dev: {},
    optional: {},
    peer: {},
    build: {},
    overrides: {},
    workspace: { members: [], exclude: [], dependencies: {} },
    resolution: {
      strategy: "highest",
      strict_peers: false,
      allow_prerelease: false,
      single_version: false,
    },
    meta: {
      features: {},
      defaultFeatures: {},
      leadingComments,
    },
  };
}

/**
 * Apply a single parsed `(section, key, valStr)` assignment onto a manifest object.
 *
 * @param {object} manifest - Target manifest being constructed.
 * @param {string} section - Active TOML section name.
 * @param {string} key - Unquoted key name.
 * @param {string} valStr - Complete raw value expression.
 * @returns {void}
 */
function applyManifestEntry(manifest, section, key, valStr) {
  if (section === "package") {
    if (key in manifest.package) manifest.package[key] = unquoteToml(valStr);
  } else if (section === "toolchain") {
    manifest.toolchain[key] = unquoteToml(valStr);
  } else if (section === "features") {
    manifest.features[key] = parseTomlArray(valStr).map(String);
  } else if (section === "resolution") {
    if (key === "strategy") {
      manifest.resolution.strategy = unquoteToml(valStr).toLowerCase() === "mvs" ? "mvs" : "highest";
    } else if (key === "strict_peers") {
      manifest.resolution.strict_peers = valStr === "true";
    } else if (key === "allow_prerelease") {
      manifest.resolution.allow_prerelease = valStr === "true";
    } else if (key === "single_version" || key === "backtrack") {
      manifest.resolution.single_version = valStr === "true";
    }
  } else if (section === "workspace") {
    if (key === "members") manifest.workspace.members = parseTomlArray(valStr).map(String);
    else if (key === "exclude") manifest.workspace.exclude = parseTomlArray(valStr).map(String);
  } else if (section === "workspace.dependencies") {
    const val = valStr.startsWith("{") ? parseTomlInlineTable(valStr) : unquoteToml(valStr);
    const norm = normalizeDepEntry(key, val);
    manifest.workspace.dependencies[key] = norm.spec;
    if (norm.features.length > 0) manifest.meta.features[key] = norm.features;
  } else if (section === "overrides" || section === "resolutions" || section === "patch") {
    manifest.overrides[key] = unquoteToml(valStr);
  } else if (
    section === "dependencies" ||
    section === "dev" ||
    section === "dev-dependencies" ||
    section === "optional" ||
    section === "optional-dependencies" ||
    section === "peer" ||
    section === "peer-dependencies" ||
    section === "build" ||
    section === "build-dependencies"
  ) {
    const val = valStr.startsWith("{") ? parseTomlInlineTable(valStr) : unquoteToml(valStr);
    const norm = normalizeDepEntry(key, val);
    if (norm.features.length > 0) manifest.meta.features[key] = norm.features;
    if (!norm.defaultFeatures) manifest.meta.defaultFeatures[key] = false;
    if (section === "dependencies" && norm.optional) manifest.optional[key] = norm.spec;
    else if (section === "dependencies") manifest.dependencies[key] = norm.spec;
    else if (section === "dev" || section === "dev-dependencies") manifest.dev[key] = norm.spec;
    else if (section === "optional" || section === "optional-dependencies") manifest.optional[key] = norm.spec;
    else if (section === "peer" || section === "peer-dependencies") manifest.peer[key] = norm.spec;
    else manifest.build[key] = norm.spec;
  }
}

/**
 * Parse a `upkg.toml` document into a structured manifest object.
 *
 * @param {string} tomlText - Raw contents of `upkg.toml`.
 * @returns {ReturnType<typeof createEmptyManifest>} Parsed manifest representation.
 */
export function parseManifest(tomlText) {
  const normalized = String(tomlText ?? "").replace(/\r\n/g, "\n");
  const manifest = createEmptyManifest(extractLeadingComments(normalized));
  const lines = normalized.split("\n");
  let section = "";
  let i = 0;

  while (i < lines.length) {
    const cleaned = stripTomlComment(lines[i]);
    i++;
    if (!cleaned) continue;

    if (cleaned.startsWith("[") && cleaned.endsWith("]") && !cleaned.startsWith("[[")) {
      section = cleaned.slice(1, -1).trim();
      continue;
    }

    const eq = findUnquotedEquals(cleaned);
    if (eq < 0) continue;

    const key = unquoteToml(cleaned.slice(0, eq).trim());
    const initialVal = cleaned.slice(eq + 1).trim();
    const collected = collectMultilineValue(lines, i, initialVal);
    i = collected.nextIndex;

    applyManifestEntry(manifest, section, key, collected.value);
  }

  return manifest;
}

/**
 * Read and parse `upkg.toml` from a project directory.
 *
 * @param {string} dir - Project root directory.
 * @returns {ReturnType<typeof parseManifest> | null} Parsed manifest, or `null` if `upkg.toml` is absent.
 */
export function readManifest(dir) {
  const mp = path.join(dir, "upkg.toml");
  if (!fs.existsSync(mp)) return null;
  return parseManifest(fs.readFileSync(mp, "utf8"));
}

/**
 * Serialize a section map of `key = "value"` entries in deterministic ASCII key order.
 *
 * @param {string} title - TOML table header name.
 * @param {Record<string, string>} map - Section entries.
 * @param {boolean} [includeIfEmpty=false] - Whether to emit the header when `map` is empty.
 * @param {Record<string, string[]>} [depFeatures={}] - Optional per-dependency feature lists.
 * @returns {string} Rendered TOML section block (or `""` if omitted).
 */
function serializeMapSection(title, map, includeIfEmpty = false, depFeatures = {}) {
  const keys = Object.keys(map || {}).sort(asciiCompare);
  if (keys.length === 0 && !includeIfEmpty) return "";
  const out = [`[${title}]`];
  for (const k of keys) {
    const feats = depFeatures[k];
    if (Array.isArray(feats) && feats.length > 0 && title === "dependencies") {
      const featArr = `[${feats.map(quoteToml).join(", ")}]`;
      out.push(`${formatTomlKey(k)} = { spec = ${quoteToml(map[k])}, features = ${featArr} }`);
    } else {
      out.push(`${formatTomlKey(k)} = ${quoteToml(map[k])}`);
    }
  }
  return out.join("\n");
}

/**
 * Serialize a structured manifest object back into canonical, deterministic `upkg.toml` text.
 *
 * @param {ReturnType<typeof parseManifest>} manifest - Manifest object to serialize.
 * @param {{preserveComments?: boolean}} [opts={}] - Optional serialization flags.
 * @returns {string} Canonical TOML string ending with a single newline.
 */
export function serializeManifest(manifest, opts = {}) {
  const blocks = [];
  if (opts.preserveComments && manifest.meta?.leadingComments?.length > 0) {
    blocks.push(manifest.meta.leadingComments.join("\n"));
  }

  const pkgLines = ["[package]"];
  if (manifest.package.name) pkgLines.push(`name = ${quoteToml(manifest.package.name)}`);
  pkgLines.push(`version = ${quoteToml(manifest.package.version || "0.1.0")}`);
  for (const f of ["edition", "description", "license", "homepage", "repository", "entry", "up_version"]) {
    if (manifest.package[f]) pkgLines.push(`${f} = ${quoteToml(manifest.package[f])}`);
  }
  blocks.push(pkgLines.join("\n"));

  const toolchainSection = serializeMapSection("toolchain", manifest.toolchain, false);
  if (toolchainSection) blocks.push(toolchainSection);

  const featureKeys = Object.keys(manifest.features || {}).sort(asciiCompare);
  if (featureKeys.length > 0) {
    const fLines = ["[features]"];
    for (const k of featureKeys) {
      fLines.push(`${formatTomlKey(k)} = [${(manifest.features[k] || []).map(quoteToml).join(", ")}]`);
    }
    blocks.push(fLines.join("\n"));
  }

  const hasWorkspace =
    (manifest.workspace?.members?.length > 0) ||
    Object.keys(manifest.workspace?.dependencies || {}).length > 0;
  if (hasWorkspace) {
    const wsLines = ["[workspace]"];
    wsLines.push(`members = [${[...(manifest.workspace.members || [])].sort(asciiCompare).map(quoteToml).join(", ")}]`);
    if (manifest.workspace.exclude?.length > 0) {
      wsLines.push(`exclude = [${[...manifest.workspace.exclude].sort(asciiCompare).map(quoteToml).join(", ")}]`);
    }
    blocks.push(wsLines.join("\n"));
    const wsDeps = serializeMapSection("workspace.dependencies", manifest.workspace.dependencies, false);
    if (wsDeps) blocks.push(wsDeps);
  }

  const res = manifest.resolution;
  if (res && (res.strategy !== "highest" || res.strict_peers || res.allow_prerelease || res.single_version)) {
    const resLines = ["[resolution]", `strategy = ${quoteToml(res.strategy)}`];
    if (res.strict_peers) resLines.push("strict_peers = true");
    if (res.allow_prerelease) resLines.push("allow_prerelease = true");
    if (res.single_version) resLines.push("single_version = true");
    blocks.push(resLines.join("\n"));
  }

  blocks.push(serializeMapSection("dependencies", manifest.dependencies, true, manifest.meta?.features || {}));
  for (const [secName, secMap] of [
    ["dev", manifest.dev],
    ["optional", manifest.optional],
    ["peer", manifest.peer],
    ["build", manifest.build],
    ["overrides", manifest.overrides],
  ]) {
    const rendered = serializeMapSection(secName, secMap, false);
    if (rendered) blocks.push(rendered);
  }

  return `${blocks.filter(Boolean).join("\n\n")}\n`;
}

/**
 * Write a manifest object to `<dir>/upkg.toml`.
 *
 * @param {string} dir - Target directory.
 * @param {ReturnType<typeof parseManifest>} manifest - Manifest object to write.
 * @returns {string} Absolute path to the written `upkg.toml`.
 */
export function writeManifest(dir, manifest) {
  const mp = path.join(dir, "upkg.toml");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(mp, serializeManifest(manifest), "utf8");
  return mp;
}

/**
 * Format a tagged record as sorted `key=value;` pairs matching `up v0.5.0` (`pkgAppendSortedPairs`).
 *
 * @param {string} tag - Section tag prefix (for example `"deps"` or `"dev"`).
 * @param {Record<string, string>} obj - Key-value dependency map.
 * @returns {string} Canonical line ending with `\n`.
 */
function formatHashPairs(tag, obj) {
  const pairs = Object.entries(obj || {})
    .map(([k, v]) => `${k}=${v}`)
    .sort(asciiCompare);
  return `${tag}:${pairs.map((p) => `${p};`).join("")}\n`;
}

/**
 * Format a tagged record sorted by key matching `up v0.5.0` (`pkgAppendSortedMap`).
 *
 * @param {string} tag - Section tag prefix (for example `"overrides"` or `"wsdeps"`).
 * @param {Record<string, string>} obj - Key-value string map.
 * @returns {string} Canonical line ending with `\n`.
 */
function formatHashMap(tag, obj) {
  const keys = Object.keys(obj || {}).sort(asciiCompare);
  return `${tag}:${keys.map((k) => `${k}=${obj[k]};`).join("")}\n`;
}

/**
 * Compute a canonical SHA-256 fingerprint of a manifest's dependency-relevant fields.
 * Matches `up v0.5.0`'s `pkgComputeManifestHash` byte-for-byte so `up.lock` files are
 * interoperable between `up pkg` and the standalone `upkg` CLI.
 *
 * @param {ReturnType<typeof parseManifest>} manifest - Parsed manifest.
 * @param {Array<{relPath: string, name?: string, manifest: ReturnType<typeof parseManifest>}>} [workspaceMembers=[]] - Optional member manifests.
 * @returns {string} Prefixed SHA-256 digest (`sha256:<hex>`).
 */
export function computeManifestHash(manifest, workspaceMembers = []) {
  const res = manifest.resolution || { strategy: "highest", strict_peers: false, allow_prerelease: false };
  const sp = res.strict_peers ? "1" : "0";
  const ap = res.allow_prerelease ? "1" : "0";
  const wsm = [...(manifest.workspace?.members || [])].sort(asciiCompare);
  const wse = [...(manifest.workspace?.exclude || [])].sort(asciiCompare);
  const members = [...(workspaceMembers || [])].sort((a, b) => asciiCompare(a.relPath, b.relPath));

  let buf = "";
  buf += formatHashPairs("deps", manifest.dependencies);
  buf += formatHashPairs("dev", manifest.dev);
  buf += formatHashPairs("opt", manifest.optional);
  buf += formatHashPairs("peer", manifest.peer);
  buf += formatHashPairs("build", manifest.build);
  buf += formatHashMap("overrides", manifest.overrides);
  buf += `res:${res.strategy || "highest"}:${sp}:${ap}\n`;
  buf += `wsm:${wsm.map((m) => `${m};`).join("")}\n`;
  buf += `wse:${wse.map((e) => `${e};`).join("")}\n`;
  buf += formatHashMap("wsdeps", manifest.workspace?.dependencies || {});
  for (const wm of members) {
    const mName = wm.name || wm.manifest.package.name || "";
    const mVer = wm.manifest.package.version || "0.1.0";
    buf += `member:${wm.relPath}:${mName}:${mVer}\n`;
    buf += formatHashPairs("mdeps", wm.manifest.dependencies);
    buf += formatHashPairs("mdev", wm.manifest.dev);
    buf += formatHashPairs("mopt", wm.manifest.optional);
    buf += formatHashPairs("mpeer", wm.manifest.peer);
  }
  return hashBytes(buf);
}

/**
 * Expand workspace member patterns (supporting literal paths and trailing `/*` globs)
 * relative to a workspace root directory.
 *
 * @param {string} rootDir - Workspace root directory.
 * @param {string[]} patterns - Workspace `members` patterns (for example `["packages/*", "apps/cli"]`).
 * @param {string[]} [exclude=[]] - Patterns or relative paths to exclude.
 * @returns {Array<{name: string, relPath: string, absPath: string, manifest: ReturnType<typeof parseManifest>}>}
 *   Discovered workspace member packages sorted by `relPath`.
 */
export function discoverWorkspaceMembers(rootDir, patterns, exclude = []) {
  const absRoot = path.resolve(rootDir);
  const exclSet = new Set((exclude || []).map((e) => e.replace(/\/+$/, "")));
  const seen = new Set();
  const members = [];

  for (const rawPat of patterns || []) {
    const pat = String(rawPat || "").trim().replace(/\/+$/, "");
    if (!pat) continue;
    const candidates = [];
    if (pat.endsWith("/*")) {
      const parentRel = pat.slice(0, -2);
      const parentAbs = path.join(absRoot, parentRel);
      if (fs.existsSync(parentAbs) && fs.statSync(parentAbs).isDirectory()) {
        for (const ent of fs.readdirSync(parentAbs, { withFileTypes: true })) {
          if (ent.isDirectory()) candidates.push(`${parentRel}/${ent.name}`);
        }
      }
    } else {
      candidates.push(pat);
    }

    for (const rel of candidates) {
      if (exclSet.has(rel) || seen.has(rel)) continue;
      const abs = path.resolve(absRoot, rel);
      const relCheck = path.relative(absRoot, abs);
      if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) continue;
      const man = readManifest(abs);
      if (!man) continue;
      seen.add(rel);
      members.push({
        name: man.package.name || path.basename(abs),
        relPath: rel.replace(/\\/g, "/"),
        absPath: abs,
        manifest: man,
      });
    }
  }

  members.sort((a, b) => asciiCompare(a.relPath, b.relPath));
  return members;
}
