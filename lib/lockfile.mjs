/**
 * @fileoverview Deterministic Lockfile v3 (`up.lock`) reader, renderer, and diff engine.
 * Backwards-compatible with Lockfile v2 while adding `manifest_hash`, `resolution_strategy`,
 * SHA-256 + SHA-512 content integrity digests, enabled feature lists, `[overrides]` pinning,
 * workspace member roots, and structured lockfile diffs.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { formatTomlKey, parseTomlArray, quoteToml, stripTomlComment, unquoteToml } from "./manifest.mjs";
import { asciiCompare, compareSemVer, parseSemVer } from "./semver.mjs";

/** Current lockfile schema version emitted by `upkg`. */
export const LOCKFILE_VERSION = 3;

/**
 * Parse an array of `"alias = targetId"` edge strings into a sorted map.
 *
 * @param {string[]} entries - Raw edge strings from `dependencies = [...]`.
 * @returns {Record<string, string>} Map from import alias to target lockfile node ID.
 */
function parseEdgeList(entries) {
  const map = {};
  for (const raw of entries || []) {
    const s = String(raw);
    const eq = s.indexOf("=");
    if (eq < 0) continue;
    const alias = s.slice(0, eq).trim();
    const target = s.slice(eq + 1).trim();
    if (alias && target) map[alias] = target;
  }
  return map;
}

/**
 * Render an alias-to-target edge map as a deterministic multiline TOML string array.
 *
 * @param {Record<string, string>} map - Map from alias to node ID.
 * @returns {string} TOML array literal (`[]` when empty).
 */
function formatEdgeList(map) {
  const keys = Object.keys(map || {}).sort(asciiCompare);
  if (keys.length === 0) return "[]";
  const lines = ["["];
  for (const k of keys) {
    lines.push(`  ${quoteToml(`${k} = ${map[k]}`)},`);
  }
  lines.push("]");
  return lines.join("\n");
}

/**
 * Apply a parsed `(section, key, valStr)` line to the lockfile object or active package entry.
 *
 * @param {ReturnType<typeof emptyLockfile>} lock - Target lockfile.
 * @param {string} section - Active TOML section name.
 * @param {object | null} curPkg - Active `[[package]]` record when `section === "package"`.
 * @param {string} key - Unquoted TOML key.
 * @param {string} valStr - Raw TOML value token.
 * @returns {void}
 */
function applyLockfileField(lock, section, curPkg, key, valStr) {
  if (section === "") {
    if (key === "lockfile_version") lock.version = Number(valStr) || 2;
    else if (key === "manifest_hash") lock.manifestHash = unquoteToml(valStr);
    else if (key === "resolution_strategy") lock.strategy = unquoteToml(valStr) === "mvs" ? "mvs" : "highest";
  } else if (section === "root") {
    if (key === "name") lock.root.name = unquoteToml(valStr);
    else if (key === "version") lock.root.version = unquoteToml(valStr);
    else if (key === "dependencies") lock.root.dependencies = parseEdgeList(parseTomlArray(valStr));
    else if (key === "dev_dependencies") lock.root.devDependencies = parseEdgeList(parseTomlArray(valStr));
    else if (key === "optional_dependencies") lock.root.optionalDependencies = parseEdgeList(parseTomlArray(valStr));
    else if (key === "peer_dependencies") lock.root.peerDependencies = parseEdgeList(parseTomlArray(valStr));
    else if (key === "workspace_members") lock.root.workspaceMembers = parseEdgeList(parseTomlArray(valStr));
  } else if (section === "overrides") {
    lock.overrides[key] = unquoteToml(valStr);
  } else if (section === "package" && curPkg) {
    const strFields = ["id", "name", "source", "repo", "ref", "version", "commit", "integrity", "path", "scope", "license"];
    if (strFields.includes(key)) curPkg[key] = unquoteToml(valStr);
    else if (key === "integrity_sha512") curPkg.integritySha512 = unquoteToml(valStr);
    else if (key === "direct") curPkg.direct = valStr === "true";
    else if (key === "overridden") curPkg.overridden = valStr === "true";
    else if (key === "optional") curPkg.optional = valStr === "true";
    else if (key === "features") curPkg.features = parseTomlArray(valStr).map(String);
    else if (key === "dependencies") curPkg.dependencies = parseEdgeList(parseTomlArray(valStr));
    else if (key === "optional_dependencies") curPkg.optionalDependencies = parseEdgeList(parseTomlArray(valStr));
    else if (key === "peer_dependencies") curPkg.peerDependencies = parseEdgeList(parseTomlArray(valStr));
  }
}

/**
 * Parse an `up.lock` TOML document (Lockfile v2 or v3) into a structured lockfile object.
 *
 * @param {string} tomlText - Raw contents of `up.lock`.
 * @returns {ReturnType<typeof emptyLockfile>} Parsed lockfile representation.
 */
export function parseLockfile(tomlText) {
  const lock = { ...emptyLockfile(), exists: true, version: 2 };
  const lines = String(tomlText ?? "").split(/\r?\n/);
  let section = "";
  let curPkg = null;
  let i = 0;

  while (i < lines.length) {
    const cleaned = stripTomlComment(lines[i++]);
    if (!cleaned) continue;

    if (cleaned === "[[package]]") {
      curPkg = {
        id: "",
        name: "",
        source: "",
        ref: "",
        version: "",
        commit: "",
        integrity: "",
        integritySha512: "",
        path: "",
        scope: "prod",
        license: "",
        direct: false,
        overridden: false,
        optional: false,
        features: [],
        dependencies: {},
        optionalDependencies: {},
        peerDependencies: {},
      };
      lock.packages.push(curPkg);
      section = "package";
      continue;
    }

    if (cleaned.startsWith("[") && cleaned.endsWith("]")) {
      section = cleaned.slice(1, -1).trim();
      curPkg = null;
      continue;
    }

    const eq = cleaned.indexOf("=");
    if (eq < 0) continue;
    const key = unquoteToml(cleaned.slice(0, eq).trim());
    let valStr = cleaned.slice(eq + 1).trim();

    if (valStr.startsWith("[") && !valStr.endsWith("]")) {
      while (i < lines.length && !valStr.endsWith("]")) {
        const next = stripTomlComment(lines[i++]);
        if (next) valStr += ` ${next}`;
      }
    }
    applyLockfileField(lock, section, curPkg, key, valStr);
  }

  for (const pkg of lock.packages) {
    if (pkg.id) lock.byId[pkg.id] = pkg;
  }
  return lock;
}

/**
 * Create an empty sentinel lockfile structure representing a missing `up.lock`.
 *
 * @returns {{
 *   exists: boolean,
 *   version: number,
 *   manifestHash: string,
 *   strategy: "highest" | "mvs",
 *   root: {
 *     name: string,
 *     version: string,
 *     dependencies: Record<string, string>,
 *     devDependencies: Record<string, string>,
 *     optionalDependencies: Record<string, string>,
 *     peerDependencies: Record<string, string>,
 *     workspaceMembers: Record<string, string>
 *   },
 *   overrides: Record<string, string>,
 *   packages: Array<object>,
 *   byId: Record<string, object>
 * }} Empty lockfile object with `exists: false`.
 */
export function emptyLockfile() {
  return {
    exists: false,
    version: LOCKFILE_VERSION,
    manifestHash: "",
    strategy: "highest",
    root: {
      name: "",
      version: "0.1.0",
      dependencies: {},
      devDependencies: {},
      optionalDependencies: {},
      peerDependencies: {},
      workspaceMembers: {},
    },
    overrides: {},
    packages: [],
    byId: {},
  };
}

/**
 * Read and parse `<dir>/up.lock`, returning an empty lockfile descriptor when absent.
 *
 * @param {string} dir - Project root directory.
 * @returns {ReturnType<typeof emptyLockfile>} Parsed lockfile data.
 */
export function readLockfile(dir) {
  const lp = path.join(dir, "up.lock");
  if (!fs.existsSync(lp)) return emptyLockfile();
  return parseLockfile(fs.readFileSync(lp, "utf8"));
}

/**
 * Render a single `[[package]]` lockfile entry as deterministic TOML lines.
 *
 * @param {object} pkg - Package lockfile entry.
 * @returns {string[]} Rendered TOML lines for this package.
 */
function renderPackageEntry(pkg) {
  const out = [
    "",
    "[[package]]",
    `id = ${quoteToml(pkg.id)}`,
    `name = ${quoteToml(pkg.name)}`,
    `source = ${quoteToml(pkg.source)}`,
  ];
  if (pkg.ref) out.push(`ref = ${quoteToml(pkg.ref)}`);
  if (pkg.version) out.push(`version = ${quoteToml(pkg.version)}`);
  if (pkg.commit) out.push(`commit = ${quoteToml(pkg.commit)}`);
  if (pkg.integrity) out.push(`integrity = ${quoteToml(pkg.integrity)}`);
  if (pkg.integritySha512) out.push(`integrity_sha512 = ${quoteToml(pkg.integritySha512)}`);
  if (pkg.path) out.push(`path = ${quoteToml(pkg.path)}`);
  if (pkg.license) out.push(`license = ${quoteToml(pkg.license)}`);
  out.push(`scope = ${quoteToml(pkg.scope || "prod")}`);
  if (pkg.direct) out.push("direct = true");
  if (pkg.overridden) out.push("overridden = true");
  if (pkg.optional) out.push("optional = true");
  if (Array.isArray(pkg.features) && pkg.features.length > 0) {
    out.push(`features = [${[...pkg.features].sort(asciiCompare).map(quoteToml).join(", ")}]`);
  }
  out.push(`dependencies = ${formatEdgeList(pkg.dependencies)}`);
  if (Object.keys(pkg.optionalDependencies || {}).length > 0) {
    out.push(`optional_dependencies = ${formatEdgeList(pkg.optionalDependencies)}`);
  }
  if (Object.keys(pkg.peerDependencies || {}).length > 0) {
    out.push(`peer_dependencies = ${formatEdgeList(pkg.peerDependencies)}`);
  }
  return out;
}

/**
 * Render a lockfile structure into canonical, deterministically sorted Lockfile v3 TOML text.
 *
 * @param {ReturnType<typeof emptyLockfile>} lock - Lockfile object to render.
 * @returns {string} Rendered `up.lock` text.
 */
export function renderLockfile(lock) {
  const out = [
    "# Managed by upkg. Do not edit manually.",
    `lockfile_version = ${LOCKFILE_VERSION}`,
  ];
  if (lock.manifestHash) out.push(`manifest_hash = ${quoteToml(lock.manifestHash)}`);
  out.push(`resolution_strategy = ${quoteToml(lock.strategy || "highest")}`, "", "[root]");
  out.push(`name = ${quoteToml(lock.root.name || "root")}`);
  if (lock.root.version) out.push(`version = ${quoteToml(lock.root.version)}`);
  out.push(`dependencies = ${formatEdgeList(lock.root.dependencies)}`);
  if (Object.keys(lock.root.devDependencies || {}).length > 0) {
    out.push(`dev_dependencies = ${formatEdgeList(lock.root.devDependencies)}`);
  }
  if (Object.keys(lock.root.optionalDependencies || {}).length > 0) {
    out.push(`optional_dependencies = ${formatEdgeList(lock.root.optionalDependencies)}`);
  }
  if (Object.keys(lock.root.peerDependencies || {}).length > 0) {
    out.push(`peer_dependencies = ${formatEdgeList(lock.root.peerDependencies)}`);
  }
  if (Object.keys(lock.root.workspaceMembers || {}).length > 0) {
    out.push(`workspace_members = ${formatEdgeList(lock.root.workspaceMembers)}`);
  }

  const overrideKeys = Object.keys(lock.overrides || {}).sort(asciiCompare);
  if (overrideKeys.length > 0) {
    out.push("", "[overrides]");
    for (const k of overrideKeys) out.push(`${formatTomlKey(k)} = ${quoteToml(lock.overrides[k])}`);
  }

  const sortedPkgs = [...(lock.packages || [])].sort((a, b) => asciiCompare(a.id, b.id));
  for (const pkg of sortedPkgs) out.push(...renderPackageEntry(pkg));

  return `${out.join("\n")}\n`;
}

/**
 * Write a lockfile structure atomically to `<dir>/up.lock`.
 *
 * @param {string} dir - Project root directory.
 * @param {ReturnType<typeof emptyLockfile>} lock - Lockfile object to write.
 * @returns {string} Path to the written `up.lock`.
 */
export function writeLockfile(dir, lock) {
  const lp = path.join(dir, "up.lock");
  const tmp = `${lp}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
  fs.writeFileSync(tmp, renderLockfile(lock), "utf8");
  fs.renameSync(tmp, lp);
  return lp;
}

/**
 * Compute a structured diff between a previous lockfile and a newly resolved lockfile.
 * Tracks added, removed, upgraded, downgraded, and integrity/source-changed packages.
 *
 * @param {ReturnType<typeof emptyLockfile>} prevLock - Previous lockfile (may have `exists: false`).
 * @param {ReturnType<typeof emptyLockfile>} nextLock - Newly resolved lockfile.
 * @returns {{
 *   added: Array<{name: string, id: string, version: string}>,
 *   removed: Array<{name: string, id: string, version: string}>,
 *   upgraded: Array<{name: string, from: string, to: string, source: string}>,
 *   downgraded: Array<{name: string, from: string, to: string, source: string}>,
 *   changed: Array<{name: string, id: string, reason: string}>,
 *   unchanged: number,
 *   hasChanges: boolean
 * }} Structured lockfile diff report.
 */
export function diffLockfiles(prevLock, nextLock) {
  const groupBy = (list) => {
    const map = new Map();
    for (const pkg of list || []) {
      const key = `${String(pkg.source || "").replace(/^path:/, "")}::${pkg.name}`;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(pkg);
    }
    return map;
  };
  const prevBySource = groupBy(prevLock?.packages);
  const nextBySource = groupBy(nextLock?.packages);

  const added = [];
  const removed = [];
  const upgraded = [];
  const downgraded = [];
  const changed = [];
  let unchanged = 0;

  for (const key of [...new Set([...prevBySource.keys(), ...nextBySource.keys()])].sort(asciiCompare)) {
    const prevList = prevBySource.get(key) || [];
    const nextList = nextBySource.get(key) || [];

    if (prevList.length === 1 && nextList.length === 1 && prevList[0].id !== nextList[0].id) {
      const [a, b] = [prevList[0], nextList[0]];
      const svA = parseSemVer(a.version || a.ref);
      const svB = parseSemVer(b.version || b.ref);
      if (svA && svB) {
        const cmp = compareSemVer(svA, svB);
        if (cmp < 0) {
          upgraded.push({ name: b.name, from: a.version || a.ref, to: b.version || b.ref, source: b.source });
          continue;
        }
        if (cmp > 0) {
          downgraded.push({ name: b.name, from: a.version || a.ref, to: b.version || b.ref, source: b.source });
          continue;
        }
      }
      changed.push({ name: b.name, id: b.id, reason: `${a.ref || a.commit} -> ${b.ref || b.commit}` });
      continue;
    }

    const prevMap = new Map(prevList.map((p) => [p.id, p]));
    const nextMap = new Map(nextList.map((p) => [p.id, p]));

    for (const [id, p] of prevMap) {
      if (!nextMap.has(id)) removed.push({ name: p.name, id: p.id, version: p.version || p.ref });
    }
    for (const [id, p] of nextMap) {
      if (!prevMap.has(id)) {
        added.push({ name: p.name, id: p.id, version: p.version || p.ref });
      } else {
        const old = prevMap.get(id);
        if (old.integrity && p.integrity && old.integrity !== p.integrity) {
          changed.push({ name: p.name, id: p.id, reason: "integrity updated" });
        } else {
          unchanged++;
        }
      }
    }
  }

  const rootChanged =
    !prevLock?.exists ||
    prevLock.manifestHash !== nextLock.manifestHash ||
    prevLock.strategy !== nextLock.strategy;
  const hasChanges =
    rootChanged ||
    added.length > 0 ||
    removed.length > 0 ||
    upgraded.length > 0 ||
    downgraded.length > 0 ||
    changed.length > 0;

  return { added, removed, upgraded, downgraded, changed, unchanged, hasChanges };
}

/**
 * Compare two string records for exact key-value equality.
 *
 * @param {Record<string, string>} a - First record.
 * @param {Record<string, string>} b - Second record.
 * @returns {boolean} `true` when both records contain identical key-value pairs.
 */
function recordsEqual(a, b) {
  const ka = Object.keys(a || {}).sort(asciiCompare);
  const kb = Object.keys(b || {}).sort(asciiCompare);
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    if (ka[i] !== kb[i] || a[ka[i]] !== b[kb[i]]) return false;
  }
  return true;
}

/**
 * Determine whether two parsed lockfiles represent the exact same resolved dependency graph.
 * Enables `--frozen` / `check` interoperability between `up v0.4.2` (`up pkg`) and the standalone
 * `upkg` CLI regardless of minor TOML formatting differences.
 *
 * @param {ReturnType<typeof emptyLockfile>} prevLock - Existing on-disk lockfile.
 * @param {ReturnType<typeof emptyLockfile>} nextLock - Newly resolved lockfile.
 * @returns {boolean} `true` when both lockfiles are semantically equivalent.
 */
export function lockfilesEquivalent(prevLock, nextLock) {
  if (!prevLock?.exists || !nextLock) return false;
  if ((prevLock.strategy || "highest") !== (nextLock.strategy || "highest")) return false;
  if (prevLock.manifestHash && nextLock.manifestHash && prevLock.manifestHash !== nextLock.manifestHash) {
    return false;
  }
  if (!recordsEqual(prevLock.overrides, nextLock.overrides)) return false;

  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "workspaceMembers"]) {
    if (!recordsEqual(prevLock.root?.[field], nextLock.root?.[field])) return false;
  }

  const aPkgs = [...(prevLock.packages || [])].sort((a, b) => asciiCompare(a.id, b.id));
  const bPkgs = [...(nextLock.packages || [])].sort((a, b) => asciiCompare(a.id, b.id));
  if (aPkgs.length !== bPkgs.length) return false;

  for (let i = 0; i < aPkgs.length; i++) {
    const a = aPkgs[i];
    const b = bPkgs[i];
    if (
      a.id !== b.id ||
      a.name !== b.name ||
      (a.version || "") !== (b.version || "") ||
      (a.commit || "") !== (b.commit || "") ||
      (a.integrity || "") !== (b.integrity || "") ||
      (a.scope || "prod") !== (b.scope || "prod") ||
      Boolean(a.direct) !== Boolean(b.direct) ||
      Boolean(a.overridden) !== Boolean(b.overridden) ||
      Boolean(a.optional) !== Boolean(b.optional)
    ) {
      return false;
    }
    if (
      !recordsEqual(a.dependencies, b.dependencies) ||
      !recordsEqual(a.optionalDependencies, b.optionalDependencies) ||
      !recordsEqual(a.peerDependencies, b.peerDependencies)
    ) {
      return false;
    }
  }
  return true;
}
