/**
 * @fileoverview Parser, canonicalizer, validator, and serializer for `upkg.toml` manifests.
 * Supports `[package]`, `[toolchain]`, `[dependencies]`, `[dev]`, `[optional]`, `[peer]`,
 * `[build]`, `[overrides]`, `[workspace]`, `[workspace.dependencies]`, and `[resolution]`,
 * including inline tables, scoped override paths (`parent>child`), workspace protocols
 * (`workspace:*`, `workspace:^`, `workspace:~`), and canonical repository URL deduplication.
 */

import fs from "node:fs";
import path from "node:path";

import { hashBytes } from "./integrity.mjs";
import { asciiCompare } from "./semver.mjs";

/**
 * Strip unquoted inline `#` comments from a single TOML line.
 *
 * @param {string} line - Raw line from a TOML file.
 * @returns {string} Line with trailing comment removed and whitespace trimmed.
 */
export function stripTomlComment(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble) {
      return line.slice(0, i).trim();
    }
  }
  return line.trim();
}

/**
 * Unquote a TOML single-quoted or double-quoted string literal.
 *
 * @param {string} raw - Raw TOML token.
 * @returns {string} Unquoted string value.
 */
export function unquoteToml(raw) {
  const s = String(raw ?? "").trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s
      .slice(1, -1)
      .replace(/\\n/g, "\n")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1);
  }
  return s;
}

/**
 * Quote a string value as a valid TOML double-quoted string literal.
 *
 * @param {string} value - Plain string value.
 * @returns {string} Escaped TOML string literal.
 */
export function quoteToml(value) {
  const escaped = String(value ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t");
  return `"${escaped}"`;
}

/**
 * Format a TOML key, quoting it whenever it contains characters outside bare key syntax.
 *
 * @param {string} key - Manifest key name.
 * @returns {string} Bare or double-quoted TOML key.
 */
export function formatTomlKey(key) {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : quoteToml(key);
}

/**
 * Parse a TOML array of strings (`["a", "b"]`).
 *
 * @param {string} raw - TOML array literal.
 * @returns {string[]} Extracted string elements.
 */
export function parseTomlArray(raw) {
  const s = String(raw ?? "").trim();
  if (!s.startsWith("[") || !s.endsWith("]")) return [];
  const inner = s.slice(1, -1).trim();
  if (!inner) return [];

  const items = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (inDouble && ch === "\\") {
      cur += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      cur += ch;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      cur += ch;
    } else if (ch === "," && !inSingle && !inDouble) {
      const tok = cur.trim();
      if (tok) items.push(unquoteToml(tok));
      cur = "";
    } else {
      cur += ch;
    }
  }
  const tail = cur.trim();
  if (tail) items.push(unquoteToml(tail));
  return items;
}

/**
 * Parse a TOML inline table literal (such as `{ version = "^1.0.0", optional = true }`).
 *
 * @param {string} raw - TOML inline table literal.
 * @returns {Record<string, string | boolean | string[]>} Parsed key-value map.
 */
export function parseTomlInlineTable(raw) {
  const s = String(raw ?? "").trim();
  if (!s.startsWith("{") || !s.endsWith("}")) return {};
  const inner = s.slice(1, -1).trim();
  if (!inner) return {};

  const parts = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let bracketDepth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (inDouble && ch === "\\") {
      cur += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      cur += ch;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      cur += ch;
    } else if (!inSingle && !inDouble && ch === "[") {
      bracketDepth++;
      cur += ch;
    } else if (!inSingle && !inDouble && ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      cur += ch;
    } else if (ch === "," && !inSingle && !inDouble && bracketDepth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());

  const out = {};
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = unquoteToml(part.slice(0, eq).trim());
    const valStr = part.slice(eq + 1).trim();
    if (valStr === "true") out[key] = true;
    else if (valStr === "false") out[key] = false;
    else if (valStr.startsWith("[") && valStr.endsWith("]")) out[key] = parseTomlArray(valStr);
    else out[key] = unquoteToml(valStr);
  }
  return out;
}

/**
 * Determine whether a raw dependency specification refers to a remote Git repository.
 *
 * @param {string} spec - Dependency specifier string.
 * @returns {boolean} `true` if `spec` is a remote or `file://` Git URL/host specifier.
 */
export function isRemoteSpec(spec) {
  const s = String(spec ?? "").trim();
  if (!s) return false;
  if (/^(https?:\/\/|ssh:\/\/|git@|file:\/\/)/i.test(s)) return true;
  if (/^[A-Za-z0-9.-]+\.[A-Za-z]{2,}\/[^/\s]+\/[^/\s]+/.test(s)) return true;
  return false;
}

/**
 * Determine whether a dependency specification uses the workspace protocol (`workspace:*`, `workspace:^`, `workspace:~`).
 *
 * @param {string} spec - Dependency specifier string.
 * @returns {boolean} `true` if `spec` starts with `workspace:`.
 */
export function isWorkspaceSpec(spec) {
  return String(spec ?? "").trim().startsWith("workspace:");
}

/**
 * Determine whether a dependency specification points to a local filesystem directory path.
 *
 * @param {string} spec - Dependency specifier string.
 * @returns {boolean} `true` if `spec` is a relative (`./`, `../`) or absolute (`/`) path.
 */
export function isLocalPathSpec(spec) {
  const s = String(spec ?? "").trim();
  return s.startsWith("./") || s.startsWith("../") || s.startsWith("/") || /^[A-Za-z]:[\\/]/.test(s);
}

/**
 * Split a dependency specification into `[base, ref]` while preserving `git@host:...` prefixes.
 *
 * @param {string} spec - Raw specifier (for example `"github.com/org/pkg@^1.2.0"` or `"uplift@^0.1.0"`).
 * @returns {{base: string, ref: string}} Split base source and optional ref/constraint.
 */
export function splitSpec(spec) {
  const s = String(spec ?? "").trim();
  if (!s) return { base: "", ref: "" };
  if (isLocalPathSpec(s) || isWorkspaceSpec(s)) {
    return { base: s, ref: "" };
  }
  const searchStart = s.startsWith("git@") ? 4 : s.startsWith("ssh://git@") ? 10 : 0;
  const atIdx = s.lastIndexOf("@");
  if (atIdx > searchStart) {
    return {
      base: s.slice(0, atIdx).trim(),
      ref: s.slice(atIdx + 1).trim(),
    };
  }
  return { base: s, ref: "" };
}

/**
 * Normalize equivalent remote repository URLs to a single canonical source key.
 * Collapses `github.com/Org/Pkg`, `https://GitHub.com/Org/Pkg.git`, `git@github.com:Org/Pkg.git`,
 * and `ssh://git@github.com/Org/Pkg.git` into `github.com/Org/Pkg`.
 *
 * @param {string} rawBase - Repository URL or shorthand without `@ref`.
 * @returns {string} Canonical source identifier.
 */
export function canonicalRemoteBase(rawBase) {
  let s = String(rawBase ?? "").trim().replace(/\/+$/, "");
  if (!s) return "";

  if (/^file:\/\//i.test(s)) {
    let p = s.replace(/^file:\/\//i, "").replace(/\.git$/i, "").replace(/\\/g, "/");
    p = p.replace(/^\/+/, "");
    return `local/${p.replace(/:/g, "")}`;
  }

  if (s.startsWith("ssh://")) {
    s = s.slice(6);
  }
  if (s.startsWith("git@")) {
    s = s.slice(4).replace(":", "/");
  }
  s = s.replace(/^https?:\/\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "");

  const slash = s.indexOf("/");
  if (slash > 0) {
    const host = s.slice(0, slash).toLowerCase();
    const rest = s.slice(slash + 1);
    return `${host}/${rest}`;
  }
  return s.toLowerCase();
}

/**
 * Infer a short package alias from a repository URL, path, or registry specifier.
 *
 * @param {string} spec - Raw dependency specifier.
 * @returns {string} Inferred lowercase package name.
 */
export function inferNameFromSpec(spec) {
  const { base } = splitSpec(spec);
  if (!base) return "";
  const cleaned = base.replace(/\.git$/i, "").replace(/\/+$/, "");
  const segments = cleaned.split(/[/:\\]/).filter(Boolean);
  const last = segments[segments.length - 1] || "";
  return last.toLowerCase().replace(/[^a-z0-9._-]/g, "");
}

/**
 * Normalize a manifest dependency value (string or inline table) into a canonical spec string.
 *
 * @param {string} name - Dependency alias key from the manifest.
 * @param {string | Record<string, string | boolean | string[]>} rawValue - Raw string or parsed inline table.
 * @returns {{spec: string, optional: boolean, workspace: boolean, features: string[]}}
 *   Normalized dependency descriptor.
 */
function normalizeDepEntry(name, rawValue) {
  if (typeof rawValue === "string") {
    return {
      spec: rawValue.trim(),
      optional: false,
      workspace: isWorkspaceSpec(rawValue),
      features: [],
    };
  }
  const optional = Boolean(rawValue.optional);
  const features = Array.isArray(rawValue.features) ? rawValue.features : [];
  if (rawValue.workspace === true) {
    const ver = typeof rawValue.version === "string" && rawValue.version ? rawValue.version : "*";
    return { spec: `workspace:${ver}`, optional, workspace: true, features };
  }
  if (typeof rawValue.path === "string" && rawValue.path) {
    return { spec: rawValue.path, optional, workspace: false, features };
  }
  if (typeof rawValue.spec === "string" && rawValue.spec) {
    return { spec: rawValue.spec, optional, workspace: isWorkspaceSpec(rawValue.spec), features };
  }
  const repo = typeof rawValue.repo === "string" && rawValue.repo ? rawValue.repo : name;
  const ver = typeof rawValue.version === "string" && rawValue.version ? rawValue.version : "";
  const spec = ver ? `${repo}@${ver}` : repo;
  return { spec, optional, workspace: false, features };
}

/**
 * Parse a `upkg.toml` document into a structured manifest object.
 *
 * @param {string} tomlText - Raw contents of `upkg.toml`.
 * @returns {{
 *   package: {name: string, version: string, edition: string, description: string, license: string, homepage: string, repository: string, entry: string, up_version: string},
 *   toolchain: Record<string, string>,
 *   dependencies: Record<string, string>,
 *   dev: Record<string, string>,
 *   optional: Record<string, string>,
 *   peer: Record<string, string>,
 *   build: Record<string, string>,
 *   overrides: Record<string, string>,
 *   workspace: {members: string[], exclude: string[], dependencies: Record<string, string>},
 *   resolution: {strategy: "highest" | "mvs", strict_peers: boolean, allow_prerelease: boolean},
 *   meta: {features: Record<string, string[]>}
 * }} Parsed manifest representation.
 */
export function parseManifest(tomlText) {
  const manifest = {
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
    dependencies: {},
    dev: {},
    optional: {},
    peer: {},
    build: {},
    overrides: {},
    workspace: {
      members: [],
      exclude: [],
      dependencies: {},
    },
    resolution: {
      strategy: "highest",
      strict_peers: false,
      allow_prerelease: false,
    },
    meta: {
      features: {},
    },
  };

  const lines = String(tomlText ?? "").split(/\r?\n/);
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

    const eq = cleaned.indexOf("=");
    if (eq < 0) continue;

    const key = unquoteToml(cleaned.slice(0, eq).trim());
    let valStr = cleaned.slice(eq + 1).trim();

    // Support multiline TOML arrays such as `members = [\n  "packages/*",\n]`.
    if (valStr.startsWith("[") && !valStr.endsWith("]")) {
      while (i < lines.length && !valStr.endsWith("]")) {
        const nextLine = stripTomlComment(lines[i]);
        i++;
        if (nextLine) valStr += ` ${nextLine}`;
      }
    }

    if (section === "package") {
      if (key in manifest.package) {
        manifest.package[key] = unquoteToml(valStr);
      }
    } else if (section === "toolchain") {
      manifest.toolchain[key] = unquoteToml(valStr);
    } else if (section === "resolution") {
      if (key === "strategy") {
        const strat = unquoteToml(valStr).toLowerCase();
        manifest.resolution.strategy = strat === "mvs" ? "mvs" : "highest";
      } else if (key === "strict_peers") {
        manifest.resolution.strict_peers = valStr === "true";
      } else if (key === "allow_prerelease") {
        manifest.resolution.allow_prerelease = valStr === "true";
      }
    } else if (section === "workspace") {
      if (key === "members") manifest.workspace.members = parseTomlArray(valStr);
      else if (key === "exclude") manifest.workspace.exclude = parseTomlArray(valStr);
    } else if (section === "workspace.dependencies") {
      const val = valStr.startsWith("{") ? parseTomlInlineTable(valStr) : unquoteToml(valStr);
      const norm = normalizeDepEntry(key, val);
      manifest.workspace.dependencies[key] = norm.spec;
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
      if (section === "dependencies" && norm.optional) {
        manifest.optional[key] = norm.spec;
      } else if (section === "dependencies") {
        manifest.dependencies[key] = norm.spec;
      } else if (section === "dev" || section === "dev-dependencies") {
        manifest.dev[key] = norm.spec;
      } else if (section === "optional" || section === "optional-dependencies") {
        manifest.optional[key] = norm.spec;
      } else if (section === "peer" || section === "peer-dependencies") {
        manifest.peer[key] = norm.spec;
      } else {
        manifest.build[key] = norm.spec;
      }
    }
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
 * @returns {string} Rendered TOML section block (or `""` if omitted).
 */
function serializeMapSection(title, map, includeIfEmpty = false) {
  const keys = Object.keys(map || {}).sort(asciiCompare);
  if (keys.length === 0 && !includeIfEmpty) return "";
  const out = [`[${title}]`];
  for (const k of keys) {
    out.push(`${formatTomlKey(k)} = ${quoteToml(map[k])}`);
  }
  return out.join("\n");
}

/**
 * Serialize a structured manifest object back into canonical, deterministic `upkg.toml` text.
 *
 * @param {ReturnType<typeof parseManifest>} manifest - Manifest object to serialize.
 * @returns {string} Canonical TOML string ending with a single newline.
 */
export function serializeManifest(manifest) {
  const blocks = [];
  const pkgLines = ["[package]"];
  if (manifest.package.name) pkgLines.push(`name = ${quoteToml(manifest.package.name)}`);
  pkgLines.push(`version = ${quoteToml(manifest.package.version || "0.1.0")}`);
  if (manifest.package.edition) pkgLines.push(`edition = ${quoteToml(manifest.package.edition)}`);
  if (manifest.package.description) pkgLines.push(`description = ${quoteToml(manifest.package.description)}`);
  if (manifest.package.license) pkgLines.push(`license = ${quoteToml(manifest.package.license)}`);
  if (manifest.package.homepage) pkgLines.push(`homepage = ${quoteToml(manifest.package.homepage)}`);
  if (manifest.package.repository) pkgLines.push(`repository = ${quoteToml(manifest.package.repository)}`);
  if (manifest.package.entry) pkgLines.push(`entry = ${quoteToml(manifest.package.entry)}`);
  if (manifest.package.up_version) pkgLines.push(`up_version = ${quoteToml(manifest.package.up_version)}`);
  blocks.push(pkgLines.join("\n"));

  const toolchainSection = serializeMapSection("toolchain", manifest.toolchain, false);
  if (toolchainSection) blocks.push(toolchainSection);

  const hasWorkspace =
    (manifest.workspace && manifest.workspace.members && manifest.workspace.members.length > 0) ||
    (manifest.workspace && Object.keys(manifest.workspace.dependencies || {}).length > 0);
  if (hasWorkspace) {
    const wsLines = ["[workspace]"];
    const members = [...(manifest.workspace.members || [])].sort(asciiCompare);
    wsLines.push(`members = [${members.map(quoteToml).join(", ")}]`);
    if (manifest.workspace.exclude && manifest.workspace.exclude.length > 0) {
      const excl = [...manifest.workspace.exclude].sort(asciiCompare);
      wsLines.push(`exclude = [${excl.map(quoteToml).join(", ")}]`);
    }
    blocks.push(wsLines.join("\n"));
    const wsDeps = serializeMapSection("workspace.dependencies", manifest.workspace.dependencies, false);
    if (wsDeps) blocks.push(wsDeps);
  }

  if (
    manifest.resolution &&
    (manifest.resolution.strategy !== "highest" ||
      manifest.resolution.strict_peers ||
      manifest.resolution.allow_prerelease)
  ) {
    const resLines = ["[resolution]"];
    resLines.push(`strategy = ${quoteToml(manifest.resolution.strategy)}`);
    if (manifest.resolution.strict_peers) resLines.push("strict_peers = true");
    if (manifest.resolution.allow_prerelease) resLines.push("allow_prerelease = true");
    blocks.push(resLines.join("\n"));
  }

  blocks.push(serializeMapSection("dependencies", manifest.dependencies, true));
  const optionalSections = [
    ["dev", manifest.dev],
    ["optional", manifest.optional],
    ["peer", manifest.peer],
    ["build", manifest.build],
    ["overrides", manifest.overrides],
  ];
  for (const [secName, secMap] of optionalSections) {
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
 * Format a tagged record as sorted `key=value;` pairs matching `up v0.3.0` (`pkgAppendSortedPairs`).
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
 * Format a tagged record sorted by key matching `up v0.3.0` (`pkgAppendSortedMap`).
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
 * Matches `up v0.3.0`'s `pkgComputeManifestHash` byte-for-byte so `up.lock` files are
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
          if (ent.isDirectory()) {
            candidates.push(`${parentRel}/${ent.name}`);
          }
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
