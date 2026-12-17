/**
 * @fileoverview High-level `upkg` package manager commands and graph analysis operations.
 * Implements `init`, `add`, `remove`, `list`, `search`, `install`, `lock`, `sync`,
 * `update`, `outdated`, `check`, `tree`, `why`, `audit`, `tidy`, and `cache`
 * with feature parity across `uv`, `Cargo`, `pnpm`, `yarn`, `go.mod`, `NuGet`, and `Gradle`.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { ContentStore, verifyIntegrity } from "./integrity.mjs";
import { diffLockfiles, emptyLockfile, lockfilesEquivalent, readLockfile, renderLockfile, writeLockfile } from "./lockfile.mjs";
import {
  computeManifestHash,
  discoverWorkspaceMembers,
  inferNameFromSpec,
  isLocalPathSpec,
  isRemoteSpec,
  isWorkspaceSpec,
  parseManifest,
  readManifest,
  splitSpec,
  writeManifest,
} from "./manifest.mjs";
import { createTarGzFromDir, PackageProvider } from "./provider.mjs";
import { ResolutionError, resolveGraph } from "./resolver.mjs";
import { asciiCompare, classifyUpgrade, parseSemVer, satisfies, selectVersion, sortVersionsDesc } from "./semver.mjs";

/**
 * Create a PackageProvider from user options or reuse an already-constructed instance.
 *
 * @param {object} [opts={}] - Operation options that may contain `provider`, `cacheRoot`, `registryUrl`, or `memoryPackages`.
 * @returns {PackageProvider} Ready-to-use package provider.
 */
function ensureProvider(opts = {}) {
  if (opts.provider instanceof PackageProvider) return opts.provider;
  return new PackageProvider({
    cacheRoot: opts.cacheRoot,
    registryUrl: opts.registryUrl,
    fetchImpl: opts.fetchImpl,
    memoryPackages: opts.memoryPackages,
    useCas: opts.useCas,
  });
}

/**
 * Initialize a new `upkg.toml` manifest inside `dir`.
 *
 * @param {string} dir - Project directory.
 * @param {{name?: string, version?: string, workspace?: boolean, force?: boolean}} [opts={}] - Init options.
 * @returns {{created: boolean, path: string, manifest: ReturnType<typeof parseManifest>}} Initialization result.
 */
export function initProject(dir, opts = {}) {
  const absDir = path.resolve(dir);
  const mp = path.join(absDir, "upkg.toml");
  if (fs.existsSync(mp) && !opts.force) {
    return { created: false, path: mp, manifest: readManifest(absDir) };
  }
  const pkgName = opts.name || path.basename(absDir).toLowerCase().replace(/[^a-z0-9._-]/g, "-") || "app";
  const manifest = parseManifest(
    [
      "[package]",
      `name = "${pkgName}"`,
      `version = "${opts.version || "0.1.0"}"`,
      opts.workspace ? '\n[workspace]\nmembers = ["packages/*"]' : "",
      "",
      "[dependencies]",
    ]
      .filter(Boolean)
      .join("\n")
  );
  writeManifest(absDir, manifest);
  return { created: true, path: mp, manifest };
}

/**
 * Add or update a dependency in `upkg.toml` and optionally resolve and update `up.lock`.
 *
 * @param {string} dir - Project root directory.
 * @param {string} nameOrSpec - Package alias or full specifier (for example `"uplift@^0.1.0"` or `"github.com/org/lib@^1.0.0"`).
 * @param {{
 *   spec?: string,
 *   dev?: boolean,
 *   optional?: boolean,
 *   peer?: boolean,
 *   build?: boolean,
 *   install?: boolean,
 *   provider?: PackageProvider,
 *   cacheRoot?: string,
 *   registryUrl?: string,
 *   memoryPackages?: object
 * }} [opts={}] - Add options.
 * @returns {Promise<{name: string, spec: string, section: string, lockResult: object | null}>} Add summary.
 */
export async function addDependency(dir, nameOrSpec, opts = {}) {
  const absDir = path.resolve(dir);
  const manifest = readManifest(absDir);
  if (!manifest) {
    throw new ResolutionError(`upkg.toml not found in ${absDir}`, { code: "ENOMANIFEST" });
  }

  let alias;
  let finalSpec;
  if (opts.spec) {
    alias = nameOrSpec.trim();
    finalSpec = opts.spec.trim();
  } else {
    const raw = nameOrSpec.trim();
    const { base, ref } = splitSpec(raw);
    if (isLocalPathSpec(raw) || isWorkspaceSpec(raw)) {
      alias = inferNameFromSpec(raw);
      finalSpec = raw;
    } else if (isRemoteSpec(base)) {
      alias = inferNameFromSpec(base);
      finalSpec = raw;
    } else {
      alias = base;
      finalSpec = ref ? `${base}@${ref}` : base;
    }
  }

  if (!alias) {
    throw new ResolutionError(`Could not infer package name from '${nameOrSpec}'`, { code: "EBADSPEC" });
  }

  const section = opts.dev
    ? "dev"
    : opts.optional
      ? "optional"
      : opts.peer
        ? "peer"
        : opts.build
          ? "build"
          : "dependencies";

  manifest[section][alias] = finalSpec;
  writeManifest(absDir, manifest);

  let lockResult = null;
  if (opts.install !== false) {
    lockResult = await installProject(absDir, { ...opts });
  }
  return { name: alias, spec: finalSpec, section, lockResult };
}

/**
 * Remove a dependency by alias from `upkg.toml` (across all dependency sections) and optionally re-lock.
 *
 * @param {string} dir - Project root directory.
 * @param {string} name - Dependency alias to remove.
 * @param {{install?: boolean, provider?: PackageProvider, cacheRoot?: string, registryUrl?: string, memoryPackages?: object}} [opts={}] - Remove options.
 * @returns {Promise<{removed: boolean, sections: string[], lockResult: object | null}>} Removal summary.
 */
export async function removeDependency(dir, name, opts = {}) {
  const absDir = path.resolve(dir);
  const manifest = readManifest(absDir);
  if (!manifest) {
    throw new ResolutionError(`upkg.toml not found in ${absDir}`, { code: "ENOMANIFEST" });
  }
  const sections = [];
  for (const sec of ["dependencies", "dev", "optional", "peer", "build"]) {
    if (Object.prototype.hasOwnProperty.call(manifest[sec], name)) {
      delete manifest[sec][name];
      sections.push(sec);
    }
  }
  if (sections.length === 0) {
    return { removed: false, sections: [], lockResult: null };
  }
  writeManifest(absDir, manifest);
  let lockResult = null;
  if (opts.install !== false) {
    lockResult = await installProject(absDir, { ...opts });
  }
  return { removed: true, sections, lockResult };
}

/**
 * List direct dependencies declared in `upkg.toml` grouped by section.
 *
 * @param {string} dir - Project root directory.
 * @returns {{
 *   package: ReturnType<typeof parseManifest>["package"],
 *   toolchain: Record<string, string>,
 *   dependencies: Record<string, string>,
 *   dev: Record<string, string>,
 *   optional: Record<string, string>,
 *   peer: Record<string, string>,
 *   build: Record<string, string>,
 *   overrides: Record<string, string>,
 *   workspaceMembers: string[]
 * }} Direct dependency listing.
 */
export function listProject(dir) {
  const absDir = path.resolve(dir);
  const manifest = readManifest(absDir);
  if (!manifest) {
    throw new ResolutionError(`upkg.toml not found in ${absDir}`, { code: "ENOMANIFEST" });
  }
  return {
    package: manifest.package,
    toolchain: manifest.toolchain,
    dependencies: manifest.dependencies,
    dev: manifest.dev,
    optional: manifest.optional,
    peer: manifest.peer,
    build: manifest.build,
    overrides: manifest.overrides,
    workspaceMembers: manifest.workspace.members,
  };
}

/**
 * Search the sparse registry catalog by keyword.
 *
 * @param {string} [query=""] - Substring filter.
 * @param {object} [opts={}] - Provider options.
 * @returns {Promise<Array<{name: string, version: string, description: string, category: string, repo: string}>>}
 *   Matching package summaries.
 */
export async function searchRegistry(query = "", opts = {}) {
  const provider = ensureProvider(opts);
  return provider.searchCatalog(query);
}

/**
 * Resolve dependencies, materialize missing packages, and write or validate `up.lock`.
 *
 * @param {string} dir - Project root directory.
 * @param {{
 *   update?: boolean,
 *   frozen?: boolean,
 *   offline?: boolean,
 *   prod?: boolean,
 *   strategy?: "highest" | "mvs",
 *   strictPeers?: boolean,
 *   allowPrerelease?: boolean,
 *   dryRun?: boolean,
 *   verifyIntegrity?: boolean,
 *   upgradePackages?: Set<string>,
 *   upgradeLevel?: "patch" | "minor" | "major" | "latest",
 *   preciseTargets?: Map<string, string>,
 *   provider?: PackageProvider,
 *   cacheRoot?: string,
 *   registryUrl?: string,
 *   memoryPackages?: object,
 *   useCas?: boolean
 * }} [opts={}] - Installation options.
 * @returns {Promise<{
 *   lock: ReturnType<typeof emptyLockfile>,
 *   diff: ReturnType<typeof diffLockfiles>,
 *   warnings: Array<{code: string, message: string}>,
 *   profile: object,
 *   wroteLockfile: boolean
 * }>} Installation result.
 */
export async function installProject(dir, opts = {}) {
  const absDir = path.resolve(dir);
  const manifest = readManifest(absDir);
  if (!manifest) {
    throw new ResolutionError(`upkg.toml not found in ${absDir}`, { code: "ENOMANIFEST" });
  }
  const prevLock = readLockfile(absDir);
  if (opts.frozen && !prevLock.exists) {
    throw new ResolutionError("up.lock is missing (--frozen requires an up-to-date lockfile)", {
      code: "EFROZEN",
    });
  }

  const provider = ensureProvider(opts);
  const resolved = await resolveGraph({
    projectDir: absDir,
    manifest,
    prevLock,
    provider,
    opts: {
      offline: opts.offline,
      prod: opts.prod,
      updateAll: opts.update,
      upgradePackages: opts.upgradePackages,
      upgradeLevel: opts.upgradeLevel,
      preciseTargets: opts.preciseTargets,
      strategy: opts.strategy,
      strictPeers: opts.strictPeers,
      allowPrerelease: opts.allowPrerelease,
    },
  });

  const diff = diffLockfiles(prevLock, resolved.lock);
  const prevRendered = prevLock.exists ? renderLockfile(prevLock) : "";
  const nextRendered = renderLockfile(resolved.lock);

  if (opts.frozen) {
    if (opts.verifyIntegrity) {
      for (const pkg of prevLock.packages) {
        if (!pkg.integrity) continue;
        const chk = verifyIntegrity(pkg.path, pkg.integrity);
        if (!chk.ok) {
          throw new ResolutionError(
            `Integrity check failed for ${pkg.id}: ${chk.reason} (expected ${chk.expected}, got ${chk.actual || "missing"})`,
            { code: "EINTEGRITY", packageName: pkg.name }
          );
        }
      }
    }
    if (prevLock.manifestHash && prevLock.manifestHash !== resolved.lock.manifestHash) {
      throw new ResolutionError("upkg.toml changed since up.lock was generated (--frozen)", {
        code: "EFROZEN",
      });
    }
    if (diff.hasChanges || !lockfilesEquivalent(prevLock, resolved.lock)) {
      throw new ResolutionError("up.lock is out of sync with upkg.toml (--frozen)", {
        code: "EFROZEN",
      });
    }
    return {
      lock: prevLock,
      diff,
      warnings: resolved.warnings,
      profile: resolved.profile,
      wroteLockfile: false,
    };
  }

  let wroteLockfile = false;
  if (!opts.dryRun && (!prevLock.exists || prevRendered !== nextRendered)) {
    writeLockfile(absDir, resolved.lock);
    wroteLockfile = true;
  }

  return {
    lock: resolved.lock,
    diff,
    warnings: resolved.warnings,
    profile: resolved.profile,
    wroteLockfile,
  };
}

/**
 * Generate, check, or selectively upgrade `up.lock` (comparable to `uv lock`, `cargo generate-lockfile`,
 * and `gradle --write-locks`).
 *
 * @param {string} dir - Project root directory.
 * @param {{
 *   check?: boolean,
 *   upgrade?: boolean,
 *   upgradePackage?: string | string[],
 *   dryRun?: boolean,
 *   offline?: boolean,
 *   strategy?: "highest" | "mvs",
 *   provider?: PackageProvider,
 *   cacheRoot?: string,
 *   registryUrl?: string,
 *   memoryPackages?: object
 * }} [opts={}] - Lock options.
 * @returns {Promise<ReturnType<typeof installProject>>} Lock operation result.
 */
export async function lockProject(dir, opts = {}) {
  const pkgList = Array.isArray(opts.upgradePackage)
    ? opts.upgradePackage
    : opts.upgradePackage
      ? [opts.upgradePackage]
      : [];
  const upgradePackages = new Set(pkgList.map((s) => String(s).trim()).filter(Boolean));
  return installProject(dir, {
    ...opts,
    frozen: Boolean(opts.check),
    update: Boolean(opts.upgrade),
    upgradePackages,
    dryRun: Boolean(opts.dryRun),
  });
}

/**
 * Strictly synchronize the environment and verify lockfile + integrity (comparable to `uv sync`).
 *
 * @param {string} dir - Project root directory.
 * @param {{frozen?: boolean, offline?: boolean, prod?: boolean, verifyIntegrity?: boolean, provider?: PackageProvider, cacheRoot?: string, registryUrl?: string, memoryPackages?: object}} [opts={}] - Sync options.
 * @returns {Promise<ReturnType<typeof installProject>>} Sync result.
 */
export async function syncProject(dir, opts = {}) {
  return installProject(dir, {
    ...opts,
    verifyIntegrity: opts.verifyIntegrity !== false,
  });
}

/**
 * Verify offline that `up.lock` matches `upkg.toml`, all cached checkouts exist,
 * and SHA-256 integrity digests are intact.
 *
 * @param {string} dir - Project root directory.
 * @param {{verifyIntegrity?: boolean, provider?: PackageProvider, cacheRoot?: string, registryUrl?: string, memoryPackages?: object}} [opts={}] - Check options.
 * @returns {Promise<ReturnType<typeof installProject>>} Verification result.
 */
export async function checkProject(dir, opts = {}) {
  return installProject(dir, {
    ...opts,
    frozen: true,
    offline: true,
    verifyIntegrity: opts.verifyIntegrity !== false,
  });
}

/**
 * Selectively or globally update dependencies to newer SemVer versions while keeping unrelated
 * lockfile pins untouched (comparable to `cargo update -p`, `pnpm up`, `uv lock --upgrade-package`).
 *
 * @param {string} dir - Project root directory.
 * @param {{
 *   packages?: string[],
 *   level?: "patch" | "minor" | "major" | "latest",
 *   precise?: string,
 *   dryRun?: boolean,
 *   save?: boolean,
 *   strategy?: "highest" | "mvs",
 *   provider?: PackageProvider,
 *   cacheRoot?: string,
 *   registryUrl?: string,
 *   memoryPackages?: object
 * }} [opts={}] - Update options.
 * @returns {Promise<{
 *   lock: ReturnType<typeof emptyLockfile>,
 *   diff: ReturnType<typeof diffLockfiles>,
 *   savedManifest: boolean,
 *   dryRun: boolean
 * }>} Update report.
 */
export async function updateProject(dir, opts = {}) {
  const absDir = path.resolve(dir);
  const manifest = readManifest(absDir);
  if (!manifest) {
    throw new ResolutionError(`upkg.toml not found in ${absDir}`, { code: "ENOMANIFEST" });
  }

  const targets = (opts.packages || []).map((s) => String(s).trim()).filter(Boolean);
  const upgradePackages = new Set();
  const preciseTargets = new Map();

  for (const raw of targets) {
    const at = raw.lastIndexOf("@");
    if (at > 0) {
      const name = raw.slice(0, at);
      const ver = raw.slice(at + 1);
      upgradePackages.add(name);
      preciseTargets.set(name, ver);
    } else {
      upgradePackages.add(raw);
      if (opts.precise && targets.length === 1) {
        preciseTargets.set(raw, opts.precise);
      }
    }
  }

  const updateAll = targets.length === 0;
  const level = opts.level || (opts.precise ? undefined : "minor");

  // If `--level major|latest` or `--precise` is requested on direct manifest entries, temporarily relax
  // the in-memory constraint so the resolver can cross major bounds (and optionally save to upkg.toml).
  const workingManifest = JSON.parse(JSON.stringify(manifest));
  const shouldRelaxDirect = level === "major" || level === "latest" || preciseTargets.size > 0;
  if (shouldRelaxDirect) {
    for (const sec of ["dependencies", "dev", "optional", "peer"]) {
      for (const [alias, spec] of Object.entries(workingManifest[sec] || {})) {
        if (!updateAll && !upgradePackages.has(alias)) continue;
        if (isLocalPathSpec(spec) || isWorkspaceSpec(spec)) continue;
        const { base } = splitSpec(spec);
        const newRef = preciseTargets.get(alias) || "*";
        workingManifest[sec][alias] = `${base}@${newRef}`;
      }
    }
  }

  const prevLock = readLockfile(absDir);
  const provider = ensureProvider(opts);
  const resolved = await resolveGraph({
    projectDir: absDir,
    manifest: workingManifest,
    prevLock,
    provider,
    opts: {
      updateAll,
      upgradePackages,
      upgradeLevel: level,
      preciseTargets,
      strategy: opts.strategy,
    },
  });

  let savedManifest = false;
  let finalManifest = manifest;
  if (opts.save && !opts.dryRun) {
    for (const sec of ["dependencies", "dev", "optional", "peer"]) {
      for (const [alias, spec] of Object.entries(manifest[sec] || {})) {
        if (!updateAll && !upgradePackages.has(alias)) continue;
        if (isLocalPathSpec(spec) || isWorkspaceSpec(spec)) continue;
        const rootBucket =
          sec === "dev"
            ? resolved.lock.root.devDependencies
            : sec === "optional"
              ? resolved.lock.root.optionalDependencies
              : sec === "peer"
                ? resolved.lock.root.peerDependencies
                : resolved.lock.root.dependencies;
        const targetId = rootBucket[alias];
        const targetNode = targetId && resolved.lock.byId[targetId];
        if (!targetNode || !targetNode.version) continue;
        const { base } = splitSpec(spec);
        const prefix = preciseTargets.has(alias) ? "" : "^";
        manifest[sec][alias] = `${base}@${prefix}${targetNode.version}`;
        savedManifest = true;
      }
    }
    if (savedManifest) {
      writeManifest(absDir, manifest);
      finalManifest = manifest;
    }
  }

  // Recompute manifestHash against the actual on-disk manifest so subsequent --frozen checks match!
  const wsMembers = discoverWorkspaceMembers(
    absDir,
    finalManifest.workspace?.members || [],
    finalManifest.workspace?.exclude || []
  );
  resolved.lock.manifestHash = computeManifestHash(finalManifest, wsMembers);

  const diff = diffLockfiles(prevLock, resolved.lock);
  if (!opts.dryRun) {
    writeLockfile(absDir, resolved.lock);
  }

  return {
    lock: resolved.lock,
    diff,
    savedManifest,
    dryRun: Boolean(opts.dryRun),
  };
}

/**
 * Inspect direct (and optionally transitive) dependencies to report Current, Wanted, and Latest versions
 * (comparable to `pnpm outdated`, `yarn outdated`, `dotnet list package --outdated`).
 *
 * @param {string} dir - Project root directory.
 * @param {{all?: boolean, provider?: PackageProvider, cacheRoot?: string, registryUrl?: string, memoryPackages?: object}} [opts={}] - Outdated options.
 * @returns {Promise<Array<{
 *   name: string,
 *   source: string,
 *   section: string,
 *   current: string,
 *   wanted: string,
 *   latest: string,
 *   upgradeKind: string,
 *   outdated: boolean
 * }>>} Sorted list of dependency version status rows.
 */
export async function outdatedProject(dir, opts = {}) {
  const absDir = path.resolve(dir);
  const manifest = readManifest(absDir);
  if (!manifest) {
    throw new ResolutionError(`upkg.toml not found in ${absDir}`, { code: "ENOMANIFEST" });
  }
  const lock = readLockfile(absDir);
  if (!lock.exists) {
    throw new ResolutionError("up.lock not found (run 'upkg install' first)", { code: "ENOLOCK" });
  }

  const provider = ensureProvider(opts);
  const rows = [];
  const seenIds = new Set();

  const inspectEntry = async (alias, section, rawSpec, nodeId) => {
    const node = lock.byId[nodeId];
    if (!node || seenIds.has(`${section}:${node.id}`)) return;
    if (node.source.startsWith("path:") || node.source.startsWith("workspace:")) return;
    seenIds.add(`${section}:${node.id}`);

    const { base, ref } = splitSpec(rawSpec || `${node.source}@*`);
    const regName = !isRemoteSpec(base) ? base.toLowerCase() : node.name.toLowerCase();
    const tags = await provider.listTags(node.source, node.source, { registryName: regName });
    if (tags.length === 0) return;

    const current = node.version || node.ref;
    const wantedTag = selectVersion(tags, [ref || "*"], { strategy: "highest" }) || current;
    const latestTag = selectVersion(tags, ["*"], { strategy: "highest" }) || current;
    const wanted = parseSemVer(wantedTag)?.normalized || wantedTag;
    const latest = parseSemVer(latestTag)?.normalized || latestTag;
    const upgradeKind = classifyUpgrade(current, latest);

    rows.push({
      name: alias,
      source: node.source,
      section,
      current,
      wanted,
      latest,
      upgradeKind,
      outdated: current !== wanted || current !== latest,
    });
  };

  const rootSections = [
    ["dependencies", manifest.dependencies, lock.root.dependencies],
    ["dev", manifest.dev, lock.root.devDependencies],
    ["optional", manifest.optional, lock.root.optionalDependencies],
    ["peer", manifest.peer, lock.root.peerDependencies],
  ];

  for (const [secName, manMap, lockMap] of rootSections) {
    for (const alias of Object.keys(lockMap || {}).sort(asciiCompare)) {
      await inspectEntry(alias, secName, manMap[alias], lockMap[alias]);
    }
  }

  if (opts.all) {
    for (const pkg of lock.packages) {
      if (pkg.direct) continue;
      await inspectEntry(pkg.name, "transitive", `${pkg.source}@*`, pkg.id);
    }
  }

  rows.sort((a, b) => asciiCompare(a.name, b.name) || asciiCompare(a.section, b.section));
  return rows;
}

/**
 * Render the resolved dependency tree from `up.lock` with markers for shared `(*)`,
 * multi-version `[isolated]`, circular `(cycle)`, overridden `[override]`, and `[workspace]` nodes.
 *
 * @param {string} dir - Project root directory.
 * @param {{depth?: number, duplicatesOnly?: boolean}} [opts={}] - Tree display options.
 * @returns {{text: string, uniquePackages: number, multiVersionGroups: number, duplicates: Record<string, string[]>}}
 *   Formatted tree text and graph summary.
 */
export function treeProject(dir, opts = {}) {
  const absDir = path.resolve(dir);
  const lock = readLockfile(absDir);
  if (!lock.exists) {
    throw new ResolutionError("up.lock not found (run 'upkg install' first)", { code: "ENOLOCK" });
  }

  const maxDepth = typeof opts.depth === "number" && opts.depth >= 0 ? opts.depth : Infinity;
  const byName = new Map();
  for (const pkg of lock.packages) {
    if (!byName.has(pkg.name)) byName.set(pkg.name, []);
    byName.get(pkg.name).push(pkg.id);
  }
  const duplicates = {};
  for (const [name, ids] of byName) {
    if (ids.length > 1) duplicates[name] = ids;
  }

  const lines = [`${lock.root.name || "root"}@${lock.root.version || "0.1.0"}`];
  const seenPrinted = new Set();

  /**
   * Recursively append formatted tree lines for one edge.
   *
   * @param {string} nodeId - Target node ID.
   * @param {string} alias - Import alias used by parent.
   * @param {string} prefix - Current indentation prefix.
   * @param {boolean} isLast - Whether this edge is the last sibling.
   * @param {Set<string>} ancStack - Active recursion stack for cycle detection.
   * @param {number} depth - Current depth from root.
   * @param {string} tag - Optional scope badge (`dev`, `optional`, `workspace`).
   * @returns {void}
   */
  function visit(nodeId, alias, prefix, isLast, ancStack, depth, tag) {
    const node = lock.byId[nodeId];
    if (!node) return;
    const branch = isLast ? "└── " : "├── ";
    const markers = [];
    if (tag) markers.push(`[${tag}]`);
    if (node.scope === "workspace" && tag !== "workspace") markers.push("[workspace]");
    if (node.overridden) markers.push("[override]");
    if (duplicates[node.name]) markers.push("[isolated]");

    const label = `${alias === node.name ? node.name : `${alias} -> ${node.name}`}@${node.version || node.ref}`;
    const suffix = markers.length > 0 ? ` ${markers.join(" ")}` : "";

    if (ancStack.has(nodeId)) {
      lines.push(`${prefix}${branch}${label}${suffix} (cycle)`);
      return;
    }
    if (seenPrinted.has(nodeId)) {
      lines.push(`${prefix}${branch}${label}${suffix} (*)`);
      return;
    }
    lines.push(`${prefix}${branch}${label}${suffix}`);
    seenPrinted.add(nodeId);
    if (depth >= maxDepth) return;

    ancStack.add(nodeId);
    const childPrefix = prefix + (isLast ? "    " : "│   ");
    const children = [];
    for (const k of Object.keys(node.dependencies || {}).sort(asciiCompare)) {
      children.push({ alias: k, id: node.dependencies[k], tag: "" });
    }
    for (const k of Object.keys(node.optionalDependencies || {}).sort(asciiCompare)) {
      children.push({ alias: k, id: node.optionalDependencies[k], tag: "optional" });
    }
    for (let i = 0; i < children.length; i++) {
      visit(children[i].id, children[i].alias, childPrefix, i === children.length - 1, ancStack, depth + 1, children[i].tag);
    }
    ancStack.delete(nodeId);
  }

  const rootChildren = [];
  for (const k of Object.keys(lock.root.workspaceMembers || {}).sort(asciiCompare)) {
    rootChildren.push({ alias: k, id: lock.root.workspaceMembers[k], tag: "workspace" });
  }
  for (const k of Object.keys(lock.root.dependencies || {}).sort(asciiCompare)) {
    rootChildren.push({ alias: k, id: lock.root.dependencies[k], tag: "" });
  }
  for (const k of Object.keys(lock.root.devDependencies || {}).sort(asciiCompare)) {
    rootChildren.push({ alias: k, id: lock.root.devDependencies[k], tag: "dev" });
  }
  for (const k of Object.keys(lock.root.optionalDependencies || {}).sort(asciiCompare)) {
    rootChildren.push({ alias: k, id: lock.root.optionalDependencies[k], tag: "optional" });
  }

  const filteredRoot = opts.duplicatesOnly
    ? rootChildren.filter((c) => {
        const node = lock.byId[c.id];
        return node && (duplicates[node.name] || Object.keys(duplicates).length > 0);
      })
    : rootChildren;

  for (let i = 0; i < filteredRoot.length; i++) {
    visit(filteredRoot[i].id, filteredRoot[i].alias, "", i === filteredRoot.length - 1, new Set(), 1, filteredRoot[i].tag);
  }

  const multiCount = Object.keys(duplicates).length;
  lines.push("");
  lines.push(`${lock.packages.length} unique package(s), ${multiCount} multi-version group(s)`);

  return {
    text: lines.join("\n"),
    uniquePackages: lock.packages.length,
    multiVersionGroups: multiCount,
    duplicates,
  };
}

/**
 * Trace every dependency path from the root manifest to all installed instances of `targetName`
 * (comparable to `pnpm why`, `yarn why`, `go mod why`, `cargo tree -i`, `gradle dependencyInsight`).
 * Handles diamond graphs, multi-version clusters, workspaces, and cycles safely.
 *
 * @param {string} dir - Project root directory.
 * @param {string} targetName - Package name or full node ID to explain.
 * @returns {{
 *   target: string,
 *   matches: Array<{id: string, name: string, version: string, source: string, paths: string[][]}>,
 *   text: string
 * }} Inverted dependency trace report.
 */
export function whyProject(dir, targetName) {
  const absDir = path.resolve(dir);
  const lock = readLockfile(absDir);
  if (!lock.exists) {
    throw new ResolutionError("up.lock not found (run 'upkg install' first)", { code: "ENOLOCK" });
  }

  const query = String(targetName || "").trim();
  const targetNodes = lock.packages.filter((p) => p.name === query || p.id === query);
  const targetIds = new Set(targetNodes.map((n) => n.id));
  const pathsByTarget = new Map(targetNodes.map((n) => [n.id, []]));

  const rootLabel = `${lock.root.name || "root"}@${lock.root.version || "0.1.0"}`;

  /**
   * Depth-first search collecting all simple paths from root to matching target nodes.
   *
   * @param {string} currentId - Current lockfile node ID.
   * @param {string[]} trail - Human-readable node labels along the current path.
   * @param {Set<string>} visited - Visited node IDs on the active stack to prevent cycle looping.
   * @returns {void}
   */
  function dfs(currentId, trail, visited) {
    const node = lock.byId[currentId];
    if (!node) return;
    const label = `${node.name}@${node.version || node.ref}`;
    const nextTrail = [...trail, label];

    if (targetIds.has(currentId)) {
      pathsByTarget.get(currentId).push(nextTrail);
    }

    if (visited.has(currentId)) return;
    visited.add(currentId);

    const edges = {
      ...node.dependencies,
      ...node.optionalDependencies,
    };
    for (const k of Object.keys(edges).sort(asciiCompare)) {
      dfs(edges[k], nextTrail, visited);
    }
    visited.delete(currentId);
  }

  const rootEdges = [
    ...Object.entries(lock.root.workspaceMembers || {}),
    ...Object.entries(lock.root.dependencies || {}),
    ...Object.entries(lock.root.devDependencies || {}),
    ...Object.entries(lock.root.optionalDependencies || {}),
  ].sort((a, b) => asciiCompare(a[0], b[0]));

  for (const [, id] of rootEdges) {
    dfs(id, [rootLabel], new Set());
  }

  const matches = targetNodes.map((n) => ({
    id: n.id,
    name: n.name,
    version: n.version || n.ref,
    source: n.source,
    paths: pathsByTarget.get(n.id) || [],
  }));

  const lines = [];
  if (matches.length === 0) {
    lines.push(`Package '${query}' is not present in up.lock.`);
  } else {
    for (const m of matches) {
      lines.push(`${m.name}@${m.version} (${m.source})`);
      for (const p of m.paths) {
        lines.push(`  ${p.join(" -> ")}`);
      }
    }
  }

  return { target: query, matches, text: lines.join("\n") };
}

/**
 * Audit the lockfile and cached packages for integrity tampering, missing checkouts,
 * duplicate multi-version packages, unpinned branch references, pre-release versions,
 * and optional security advisories.
 *
 * @param {string} dir - Project root directory.
 * @param {{advisories?: Array<{package: string, range: string, id: string, severity: string, summary: string}>, strict?: boolean}} [opts={}] - Audit options.
 * @returns {{
 *   ok: boolean,
 *   checked: number,
 *   findings: Array<{severity: "error" | "warning", code: string, packageId: string, message: string}>,
 *   summary: {errors: number, warnings: number}
 * }} Structured audit report.
 */
export function auditProject(dir, opts = {}) {
  const absDir = path.resolve(dir);
  const lock = readLockfile(absDir);
  if (!lock.exists) {
    throw new ResolutionError("up.lock not found (run 'upkg install' first)", { code: "ENOLOCK" });
  }

  const findings = [];
  const nameCounts = new Map();

  for (const pkg of lock.packages) {
    nameCounts.set(pkg.name, (nameCounts.get(pkg.name) || 0) + 1);

    if (pkg.integrity) {
      const chk = verifyIntegrity(pkg.path, pkg.integrity);
      if (!chk.ok) {
        findings.push({
          severity: "error",
          code: "INTEGRITY_MISMATCH",
          packageId: pkg.id,
          message: `${pkg.id}: ${chk.reason}`,
        });
      }
    } else if (pkg.path && !fs.existsSync(pkg.path)) {
      findings.push({
        severity: "error",
        code: "MISSING_CHECKOUT",
        packageId: pkg.id,
        message: `${pkg.id}: checkout path missing on disk (${pkg.path})`,
      });
    }

    if (pkg.ref === "HEAD" || pkg.ref === "main" || pkg.ref === "master") {
      findings.push({
        severity: "warning",
        code: "UNPINNED_BRANCH",
        packageId: pkg.id,
        message: `${pkg.id}: tracks mutable branch '${pkg.ref}' instead of a SemVer tag`,
      });
    }

    const sv = parseSemVer(pkg.version);
    if (sv && sv.pre.length > 0) {
      findings.push({
        severity: "warning",
        code: "PRERELEASE_VERSION",
        packageId: pkg.id,
        message: `${pkg.id}: uses pre-release version '${pkg.version}'`,
      });
    }

    for (const adv of opts.advisories || []) {
      if (adv.package === pkg.name && satisfies(pkg.version, adv.range, { allowPrerelease: true })) {
        findings.push({
          severity: adv.severity === "low" ? "warning" : "error",
          code: `ADVISORY_${adv.id}`,
          packageId: pkg.id,
          message: `${pkg.id}: ${adv.id} (${adv.severity}) ${adv.summary}`,
        });
      }
    }
  }

  for (const [name, count] of nameCounts) {
    if (count > 1) {
      findings.push({
        severity: "warning",
        code: "DUPLICATE_PACKAGE",
        packageId: name,
        message: `Package '${name}' has ${count} coexisting isolated instances in up.lock`,
      });
    }
  }

  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.filter((f) => f.severity === "warning").length;
  const ok = opts.strict ? errors === 0 && warnings === 0 : errors === 0;

  return { ok, checked: lock.packages.length, findings, summary: { errors, warnings } };
}

/**
 * Tidy a project by re-resolving to drop orphaned lockfile entries and pruning unreferenced
 * objects from the content-addressable store (comparable to `go mod tidy` + `pnpm store prune`).
 *
 * @param {string} dir - Project root directory.
 * @param {{provider?: PackageProvider, cacheRoot?: string, registryUrl?: string, memoryPackages?: object}} [opts={}] - Tidy options.
 * @returns {Promise<{removedNodes: number, prunedObjects: number, freedBytes: number, lock: ReturnType<typeof emptyLockfile>}>}
 *   Tidy summary.
 */
export async function tidyProject(dir, opts = {}) {
  const absDir = path.resolve(dir);
  const prevLock = readLockfile(absDir);
  const provider = ensureProvider(opts);
  const res = await installProject(absDir, { ...opts, provider });
  const activeDigests = new Set(res.lock.packages.map((p) => p.integrity).filter(Boolean));
  const pruneStats = provider.store.prune(activeDigests);
  const removedNodes = prevLock.exists
    ? prevLock.packages.filter((p) => !res.lock.byId[p.id]).length
    : 0;
  return {
    removedNodes,
    prunedObjects: pruneStats.removed,
    freedBytes: pruneStats.freedBytes,
    lock: res.lock,
  };
}

/**
 * Inspect, verify, prune, or clean the local `$UP_PKG_DIR` content-addressable cache store
 * (comparable to `uv cache`, `pnpm store`, `nuget locals`, and `go clean -modcache`).
 *
 * @param {"dir" | "ls" | "verify" | "prune" | "clean"} action - Cache management action.
 * @param {{cacheRoot?: string, projectDir?: string}} [opts={}] - Cache options.
 * @returns {object} Action-specific structured result.
 */
export function cacheManage(action, opts = {}) {
  const provider = ensureProvider(opts);
  const store = new ContentStore(provider.cacheRoot);

  switch (action) {
    case "dir":
      return { cacheRoot: provider.cacheRoot, storeRoot: store.storeRoot };
    case "ls": {
      const entries = store.list();
      const totalBytes = entries.reduce((sum, e) => sum + e.bytes, 0);
      return { cacheRoot: provider.cacheRoot, count: entries.length, totalBytes, entries };
    }
    case "verify":
      return store.verify();
    case "prune": {
      const lock = opts.projectDir ? readLockfile(opts.projectDir) : emptyLockfile();
      const keep = new Set(lock.packages.map((p) => p.integrity).filter(Boolean));
      return store.prune(keep);
    }
    case "clean":
      return store.clean();
    default:
      throw new ResolutionError(`Unknown cache action '${action}' (expected dir, ls, verify, prune, clean)`, {
        code: "EBADARG",
      });
  }
}

/**
 * Export all locked remote packages from `up.lock` into a self-contained offline sparse registry
 * mirror (`index.json`, `p/<name>.json`, `dl/<name>/<ver>.tar.gz` with SHA-256 checksums).
 *
 * @param {string} dir - Project root directory containing `up.lock`.
 * @param {string} outDir - Destination directory for the exported offline mirror.
 * @returns {{outDir: string, packages: number, archives: number}} Export summary.
 */
export function mirrorExportProject(dir, outDir) {
  const absDir = path.resolve(dir);
  const lock = readLockfile(absDir);
  if (!lock.exists) {
    throw new ResolutionError("up.lock not found (run 'upkg install' first)", { code: "ENOLOCK" });
  }
  const absOut = path.resolve(outDir);
  fs.mkdirSync(path.join(absOut, "p"), { recursive: true });
  fs.mkdirSync(path.join(absOut, "dl"), { recursive: true });

  const grouped = new Map();
  for (const pkg of lock.packages) {
    if (pkg.source.startsWith("path:") || pkg.source.startsWith("workspace:")) continue;
    if (!pkg.path || !fs.existsSync(pkg.path)) continue;
    if (!grouped.has(pkg.name)) grouped.set(pkg.name, []);
    grouped.get(pkg.name).push(pkg);
  }

  const indexPackages = [];
  let archives = 0;

  for (const name of [...grouped.keys()].sort(asciiCompare)) {
    const items = grouped.get(name);
    const pkgDlDir = path.join(absOut, "dl", name);
    fs.mkdirSync(pkgDlDir, { recursive: true });
    const repo = items[0].repo || `mirror.local/${name}`;
    const releases = {};
    const versions = [];

    for (const pkg of items) {
      const ver = pkg.version || "0.1.0";
      const tag = pkg.ref && pkg.ref.startsWith("v") ? pkg.ref : `v${ver}`;
      versions.push(tag);
      const gzBuf = createTarGzFromDir(pkg.path, "package/");
      const gzPath = path.join(pkgDlDir, `${ver}.tar.gz`);
      fs.writeFileSync(gzPath, gzBuf);
      const sha256 = crypto.createHash("sha256").update(gzBuf).digest("hex");
      archives++;
      const subMan = readManifest(pkg.path);
      releases[tag] = {
        version: ver,
        tarball: `file://${gzPath}`,
        sha256,
        dependencies: subMan ? subMan.dependencies : {},
      };
    }

    const sortedVers = sortVersionsDesc(versions);
    const latestTag = sortedVers[0] || "";
    const metaDoc = {
      name,
      repo,
      spec: latestTag ? `${repo}@${latestTag}` : repo,
      versions: sortedVers,
      releases,
    };
    fs.writeFileSync(path.join(absOut, "p", `${name}.json`), JSON.stringify(metaDoc, null, 2) + "\n", "utf8");
    indexPackages.push({ name, repo, version: latestTag });
  }

  fs.writeFileSync(path.join(absOut, "index.json"), JSON.stringify({ packages: indexPackages }, null, 2) + "\n", "utf8");
  return { outDir: absOut, packages: indexPackages.length, archives };
}

/**
 * Verify an exported offline mirror directory by checking `index.json`, per-package metadata,
 * archive presence, and SHA-256 digests of every `.tar.gz` archive.
 *
 * @param {string} mirrorDir - Path to the offline mirror directory.
 * @returns {{ok: boolean, checked: number, errors: string[]}} Verification summary.
 */
export function mirrorVerify(mirrorDir) {
  const absDir = path.resolve(mirrorDir);
  const idxPath = path.join(absDir, "index.json");
  if (!fs.existsSync(idxPath)) {
    return { ok: false, checked: 0, errors: [`Missing mirror index.json at ${idxPath}`] };
  }
  const idx = JSON.parse(fs.readFileSync(idxPath, "utf8"));
  const errors = [];
  let checked = 0;

  for (const entry of idx.packages || []) {
    const pFile = path.join(absDir, "p", `${entry.name}.json`);
    if (!fs.existsSync(pFile)) {
      errors.push(`Missing metadata ${pFile}`);
      continue;
    }
    const meta = JSON.parse(fs.readFileSync(pFile, "utf8"));
    for (const [tag, rel] of Object.entries(meta.releases || {})) {
      checked++;
      const fp = String(rel.tarball || "").replace(/^file:\/\//, "");
      if (!fp || !fs.existsSync(fp)) {
        errors.push(`Missing archive for ${entry.name}@${tag}: ${fp}`);
        continue;
      }
      const actual = crypto.createHash("sha256").update(fs.readFileSync(fp)).digest("hex");
      const expected = String(rel.sha256 || "").trim().toLowerCase().replace(/^sha256:/, "");
      if (expected && actual !== expected) {
        errors.push(`SHA-256 mismatch for ${entry.name}@${tag} (expected ${expected}, got ${actual})`);
      }
    }
  }
  return { ok: errors.length === 0, checked, errors };
}
