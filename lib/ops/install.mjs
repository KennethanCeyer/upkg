/**
 * @fileoverview Installation, locking, syncing, checking, manifest mutation, and selective update
 * operations for `upkg` (`init`, `add`, `remove`, `list`, `search`, `install`, `lock`, `sync`, `check`, `update`).
 */

import fs from "node:fs";
import path from "node:path";

import { verifyIntegrity } from "../integrity.mjs";
import { diffLockfiles, emptyLockfile, lockfilesEquivalent, readLockfile, renderLockfile, writeLockfile } from "../lockfile.mjs";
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
} from "../manifest.mjs";
import { PackageProvider } from "../provider.mjs";
import { ResolutionError, resolveGraph } from "../resolver.mjs";

/**
 * Create a PackageProvider from user options or reuse an already-constructed instance.
 *
 * @param {object} [opts={}] - Operation options that may contain `provider`, `cacheRoot`, `registryUrl`, or `memoryPackages`.
 * @returns {PackageProvider} Ready-to-use package provider.
 */
export function ensureProvider(opts = {}) {
  if (opts.provider instanceof PackageProvider) return opts.provider;
  return new PackageProvider({
    cacheRoot: opts.cacheRoot,
    registryUrl: opts.registryUrl,
    fetchImpl: opts.fetchImpl,
    memoryPackages: opts.memoryPackages,
    useCas: opts.useCas,
    concurrency: opts.concurrency,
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
 * @param {string} nameOrSpec - Package alias or full specifier.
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
  if (sections.length === 0) return { removed: false, sections: [], lockResult: null };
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
 * @returns {object} Direct dependency listing.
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
    features: manifest.features,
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
 * @returns {Promise<Array<object>>} Matching package summaries.
 */
export async function searchRegistry(query = "", opts = {}) {
  return ensureProvider(opts).searchCatalog(query);
}

/**
 * Verify SHA-256 and optional SHA-512 integrity digests of every locked package on disk,
 * quarantining corrupted checkouts when detected.
 *
 * @param {ReturnType<typeof emptyLockfile>} lock - Lockfile to validate.
 * @param {PackageProvider} provider - Active provider whose store hosts quarantine metadata.
 * @param {boolean} [quarantine=false] - Whether to move tampered cache directories into quarantine.
 * @returns {void}
 */
function assertLockfileIntegrity(lock, provider, quarantine = false) {
  for (const pkg of lock.packages) {
    if (pkg.integrity) {
      const chk = verifyIntegrity(pkg.path, pkg.integrity);
      if (!chk.ok) {
        if (quarantine && pkg.path && pkg.path.startsWith(provider.cacheRoot) && fs.existsSync(pkg.path)) {
          provider.store.quarantinePath(pkg.path, pkg.id, chk.reason);
        }
        throw new ResolutionError(
          `Integrity check failed for ${pkg.id}: ${chk.reason} (expected ${chk.expected}, got ${chk.actual || "missing"})`,
          { code: "EINTEGRITY", packageName: pkg.name }
        );
      }
    }
    if (pkg.integritySha512) {
      const chk512 = verifyIntegrity(pkg.path, pkg.integritySha512);
      if (!chk512.ok) {
        if (quarantine && pkg.path && pkg.path.startsWith(provider.cacheRoot) && fs.existsSync(pkg.path)) {
          provider.store.quarantinePath(pkg.path, pkg.id, chk512.reason);
        }
        throw new ResolutionError(
          `SHA-512 integrity check failed for ${pkg.id}: ${chk512.reason}`,
          { code: "EINTEGRITY", packageName: pkg.name }
        );
      }
    }
  }
}

/**
 * Resolve dependencies, materialize missing packages, and write or validate `up.lock`.
 *
 * @param {string} dir - Project root directory.
 * @param {object} [opts={}] - Installation options (`frozen`, `locked`, `offline`, `prod`, `singleVersion`, `features`, etc.).
 * @returns {Promise<{lock: ReturnType<typeof emptyLockfile>, diff: object, warnings: Array<object>, profile: object, wroteLockfile: boolean}>}
 *   Installation result.
 */
export async function installProject(dir, opts = {}) {
  const absDir = path.resolve(dir);
  const manifest = readManifest(absDir);
  if (!manifest) {
    throw new ResolutionError(`upkg.toml not found in ${absDir}`, { code: "ENOMANIFEST" });
  }
  const frozen = Boolean(opts.frozen || opts.locked);
  const prevLock = readLockfile(absDir);
  if (frozen && !prevLock.exists) {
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
      singleVersion: opts.singleVersion,
      features: opts.features,
      linkWorkspace: opts.linkWorkspace,
    },
  });

  const diff = diffLockfiles(prevLock, resolved.lock);
  const prevRendered = prevLock.exists ? renderLockfile(prevLock) : "";
  const nextRendered = renderLockfile(resolved.lock);

  if (frozen) {
    if (opts.verifyIntegrity) {
      assertLockfileIntegrity(prevLock, provider, Boolean(opts.quarantine));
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
    return { lock: prevLock, diff, warnings: resolved.warnings, profile: resolved.profile, wroteLockfile: false };
  }

  let wroteLockfile = false;
  if (!opts.dryRun && (!prevLock.exists || prevRendered !== nextRendered)) {
    writeLockfile(absDir, resolved.lock);
    wroteLockfile = true;
  }

  return { lock: resolved.lock, diff, warnings: resolved.warnings, profile: resolved.profile, wroteLockfile };
}

/**
 * Generate, check, or selectively upgrade `up.lock`.
 *
 * @param {string} dir - Project root directory.
 * @param {object} [opts={}] - Lock options.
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
 * Strictly synchronize the environment and verify lockfile + integrity.
 *
 * @param {string} dir - Project root directory.
 * @param {object} [opts={}] - Sync options.
 * @returns {Promise<ReturnType<typeof installProject>>} Sync result.
 */
export async function syncProject(dir, opts = {}) {
  return installProject(dir, { ...opts, verifyIntegrity: opts.verifyIntegrity !== false });
}

/**
 * Verify offline that `up.lock` matches `upkg.toml`, all cached checkouts exist,
 * and SHA-256/SHA-512 integrity digests are intact.
 *
 * @param {string} dir - Project root directory.
 * @param {object} [opts={}] - Check options.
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
 * lockfile pins untouched.
 *
 * @param {string} dir - Project root directory.
 * @param {object} [opts={}] - Update options.
 * @returns {Promise<{lock: ReturnType<typeof emptyLockfile>, diff: object, savedManifest: boolean, dryRun: boolean}>}
 *   Update report.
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
      upgradePackages.add(raw.slice(0, at));
      preciseTargets.set(raw.slice(0, at), raw.slice(at + 1));
    } else {
      upgradePackages.add(raw);
      if (opts.precise && targets.length === 1) preciseTargets.set(raw, opts.precise);
    }
  }

  const updateAll = targets.length === 0;
  const level = opts.level || (opts.precise ? undefined : "minor");
  const workingManifest = JSON.parse(JSON.stringify(manifest));
  if (level === "major" || level === "latest" || preciseTargets.size > 0) {
    for (const sec of ["dependencies", "dev", "optional", "peer"]) {
      for (const [alias, spec] of Object.entries(workingManifest[sec] || {})) {
        if (!updateAll && !upgradePackages.has(alias)) continue;
        if (isLocalPathSpec(spec) || isWorkspaceSpec(spec)) continue;
        const { base } = splitSpec(spec);
        workingManifest[sec][alias] = `${base}@${preciseTargets.get(alias) || "*"}`;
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
    opts: { updateAll, upgradePackages, upgradeLevel: level, preciseTargets, strategy: opts.strategy },
  });

  let savedManifest = false;
  let finalManifest = manifest;
  if (opts.save && !opts.dryRun) {
    const bucketMap = {
      dependencies: resolved.lock.root.dependencies,
      dev: resolved.lock.root.devDependencies,
      optional: resolved.lock.root.optionalDependencies,
      peer: resolved.lock.root.peerDependencies,
    };
    for (const sec of ["dependencies", "dev", "optional", "peer"]) {
      for (const [alias, spec] of Object.entries(manifest[sec] || {})) {
        if (!updateAll && !upgradePackages.has(alias)) continue;
        if (isLocalPathSpec(spec) || isWorkspaceSpec(spec)) continue;
        const targetNode = resolved.lock.byId[bucketMap[sec][alias]];
        if (!targetNode || !targetNode.version) continue;
        const { base } = splitSpec(spec);
        manifest[sec][alias] = `${base}@${preciseTargets.has(alias) ? "" : "^"}${targetNode.version}`;
        savedManifest = true;
      }
    }
    if (savedManifest) {
      writeManifest(absDir, manifest);
      finalManifest = manifest;
    }
  }

  const wsMembers = discoverWorkspaceMembers(
    absDir,
    finalManifest.workspace?.members || [],
    finalManifest.workspace?.exclude || []
  );
  resolved.lock.manifestHash = computeManifestHash(finalManifest, wsMembers);

  const diff = diffLockfiles(prevLock, resolved.lock);
  if (!opts.dryRun) writeLockfile(absDir, resolved.lock);

  return { lock: resolved.lock, diff, savedManifest, dryRun: Boolean(opts.dryRun) };
}
