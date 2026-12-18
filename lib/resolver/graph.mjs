/**
 * @fileoverview Transitive dependency graph resolver orchestrator with PubGrub single-version
 * backtracking, cross-depth reconciliation, nested multi-version isolation, workspace monorepo
 * linking, feature flags, and Highest-Compatible vs Minimum Version Selection (MVS).
 */

import fs from "node:fs";
import path from "node:path";

import { LOCKFILE_VERSION, emptyLockfile } from "../lockfile.mjs";
import {
  canonicalRemoteBase,
  computeManifestHash,
  discoverWorkspaceMembers,
  isLocalPathSpec,
  isRemoteSpec,
  isWorkspaceSpec,
  splitSpec,
} from "../manifest.mjs";
import { asciiCompare } from "../semver.mjs";
import { solveBacktracking } from "./backtrack.mjs";
import {
  collectFrontierRequests,
  partitionAndResolveLocals,
  resolveAndMaterializeRemoteGroups,
} from "./frontier.mjs";
import { buildNodeId, matchOverride, verifyPeerChecks } from "./helpers.mjs";

/**
 * Resolve a globally consistent single-version map via PubGrub backtracking before materializing
 * the full lockfile graph (Cargo/uv single-version mode).
 *
 * @param {object} ctx - Resolution context (`manifest`, `workspaceMembers`, `provider`, `prevLock`, `opts`).
 * @returns {Promise<{pinnedByRepo: Map<string, string>, backtracks: number}>} Backtracked version assignments keyed by canonical repo.
 */
async function preSolveSingleVersion(ctx) {
  const { manifest, workspaceMembers, provider, prevLock, opts, strategy, allowPrerelease } = ctx;
  const repoByName = new Map();
  const rootDeps = [];

  const collectDeps = async (man, includeDev) => {
    const out = [];
    const secs = [
      ["prod", man.dependencies || {}],
      ...(includeDev ? [["dev", man.dev || {}], ["build", man.build || {}]] : []),
    ];
    for (const [, map] of secs) {
      for (const alias of Object.keys(map).sort(asciiCompare)) {
        let raw = map[alias];
        if (isWorkspaceSpec(raw)) {
          if (manifest.workspace?.dependencies?.[alias]) raw = manifest.workspace.dependencies[alias];
          else continue;
        }
        if (isLocalPathSpec(raw)) continue;
        const ov = matchOverride(manifest.overrides, [manifest.package.name || "root"], alias);
        if (ov) {
          if (isLocalPathSpec(ov.value)) continue;
          raw = isRemoteSpec(ov.value) ? ov.value : `${splitSpec(raw).base || alias}@${ov.value}`;
        }
        const { base, ref } = splitSpec(raw);
        let repoUrl = base;
        let canon = "";
        let regName = "";
        if (!isRemoteSpec(base)) {
          regName = base.toLowerCase();
          const meta = await provider.lookupRegistry(regName, { offline: opts.offline });
          if (!meta || !meta.repo) continue;
          repoUrl = meta.repo;
          canon = canonicalRemoteBase(meta.repo);
        } else {
          canon = canonicalRemoteBase(base);
        }
        repoByName.set(canon, { repoUrl, regName, alias });
        out.push({ name: canon, constraint: ref || "*", optional: false });
      }
    }
    return out;
  };

  rootDeps.push(...(await collectDeps(manifest, !opts.prod)));
  for (const wm of workspaceMembers) rootDeps.push(...(await collectDeps(wm.manifest, !opts.prod)));

  const lockedVersions = new Map();
  if (prevLock?.exists && !opts.updateAll) {
    for (const p of prevLock.packages) {
      if (p.source && (p.ref || p.version) && !(opts.upgradePackages && opts.upgradePackages.has(p.name))) {
        lockedVersions.set(p.source, p.ref || p.version);
      }
    }
  }

  const result = await solveBacktracking(
    { rootName: manifest.package.name || "root", rootVersion: manifest.package.version || "0.1.0", rootDeps },
    async (canon) => {
      const info = repoByName.get(canon);
      if (!info) return null;
      const versions = await provider.listTags(info.repoUrl, canon, {
        offline: opts.offline,
        registryName: info.regName,
      });
      const yanked = provider.getYankedVersions(canon, info.regName);
      return {
        versions,
        yanked,
        getDeps: async (ver) => {
          const mat = await provider.materializePackage(
            { kind: info.regName ? "registry" : "git", name: info.alias, repoUrl: info.repoUrl, canonRepo: canon, ref: ver, registryName: info.regName },
            { offline: opts.offline, skipIntegrity: true }
          );
          return collectDeps(mat.manifest, false);
        },
      };
    },
    { strategy, allowPrerelease, lockedVersions }
  );

  return { pinnedByRepo: result.solution, backtracks: result.backtracks };
}

/**
 * Create local filesystem symlinks inside `<root>/.upkg/workspace/<member>` pointing to each
 * discovered workspace member directory so cross-member imports resolve locally without copying.
 *
 * @param {string} absRoot - Workspace root directory.
 * @param {Array<{name: string, absPath: string}>} workspaceMembers - Discovered workspace members.
 * @returns {Record<string, string>} Map of member name to created link path.
 */
export function linkWorkspaceMembers(absRoot, workspaceMembers) {
  if (!workspaceMembers || workspaceMembers.length === 0) return {};
  const linkDir = path.join(absRoot, ".upkg", "workspace");
  fs.mkdirSync(linkDir, { recursive: true });
  const links = {};
  for (const m of workspaceMembers) {
    const dst = path.join(linkDir, m.name);
    fs.rmSync(dst, { recursive: true, force: true });
    try {
      fs.symlinkSync(m.absPath, dst, process.platform === "win32" ? "junction" : "dir");
    } catch {
      continue;
    }
    links[m.name] = dst;
  }
  return links;
}

/**
 * Seed workspace member nodes and initial BFS frontier entries for a single resolution pass.
 *
 * @param {object} passInit - Pass initialization inputs.
 * @returns {Promise<{nodesById: Map<string, object>, rootEdges: object, frontier: Array<object>}>}
 *   Seeded node map, root edge buckets, and BFS frontier.
 */
async function seedWorkspaceAndRoot({ absRoot, rootName, manifest, workspaceMembers, provider, opts }) {
  const nodesById = new Map();
  const rootEdges = {
    dependencies: {},
    devDependencies: {},
    optionalDependencies: {},
    peerDependencies: {},
    workspaceMembers: {},
  };
  const frontier = [];

  for (const member of workspaceMembers) {
    const mat = await provider.materializePackage(
      {
        kind: "workspace",
        name: member.name,
        repoUrl: "",
        canonRepo: `workspace:${member.relPath}`,
        ref: member.manifest.package.version || "0.1.0",
        localPath: member.absPath,
      },
      { offline: opts.offline, skipIntegrity: opts.skipIntegrity }
    );
    const id = buildNodeId({ kind: "workspace", localRelPath: member.relPath });
    nodesById.set(id, {
      id,
      name: member.name,
      source: `workspace:${member.relPath}`,
      ref: member.manifest.package.version || "0.1.0",
      version: member.manifest.package.version || "0.1.0",
      commit: "",
      integrity: mat.integrity,
      integritySha512: mat.integritySha512 || "",
      path: member.absPath,
      license: mat.license || "",
      scope: "workspace",
      direct: true,
      overridden: false,
      optional: false,
      features: [],
      dependencies: {},
      optionalDependencies: {},
      peerDependencies: {},
    });
    rootEdges.workspaceMembers[member.name] = id;
    frontier.push({
      parentId: id,
      parentDir: member.absPath,
      ancestorNames: [rootName, member.name],
      manifest: member.manifest,
      isRootOrWorkspace: true,
      features: opts.features || [],
      defaultFeatures: true,
    });
  }

  frontier.unshift({
    parentId: "root",
    parentDir: absRoot,
    ancestorNames: [rootName],
    manifest,
    isRootOrWorkspace: true,
    features: opts.features || [],
    defaultFeatures: true,
  });

  return { nodesById, rootEdges, frontier };
}

/**
 * Assemble the final Lockfile v3 object and profiling telemetry after all BFS passes complete.
 *
 * @param {object} params - Final assembly parameters.
 * @returns {{lock: ReturnType<typeof emptyLockfile>, warnings: Array<object>, profile: object}}
 *   Final lockfile, warnings, and profiling metrics.
 */
function finalizeResolution({
  rootName,
  manifest,
  manifestHash,
  strategy,
  rootEdges,
  nodesById,
  warnings,
  counters,
  reconcilePasses,
  backtracks,
  tStart,
  provider,
  startStats,
}) {
  const packages = [...nodesById.values()].sort((a, b) => asciiCompare(a.id, b.id));
  const byId = {};
  const nameCounts = new Map();
  for (const pkg of packages) {
    byId[pkg.id] = pkg;
    nameCounts.set(pkg.name, (nameCounts.get(pkg.name) || 0) + 1);
  }
  return {
    lock: {
      exists: true,
      version: LOCKFILE_VERSION,
      manifestHash,
      strategy,
      root: { name: rootName, version: manifest.package.version || "0.1.0", ...rootEdges },
      overrides: { ...(manifest.overrides || {}) },
      packages,
      byId,
    },
    warnings,
    profile: {
      resolveMs: Number((performance.now() - tStart).toFixed(2)),
      ...counters,
      uniquePackages: packages.length,
      multiVersionGroups: [...nameCounts.values()].filter((c) => c > 1).length,
      reconcilePasses,
      backtracks,
      remoteQueries: provider.stats.remoteQueries - startStats.remoteQueries,
      clones: provider.stats.clones - startStats.clones,
      cacheHits: provider.stats.cacheHits - startStats.cacheHits,
      casDedupeHits: provider.stats.casDedupeHits - startStats.casDedupeHits,
    },
  };
}

/**
 * Resolve the entire transitive dependency graph for a project or workspace root.
 *
 * @param {{
 *   projectDir: string,
 *   manifest: ReturnType<import("../manifest.mjs").parseManifest>,
 *   prevLock?: ReturnType<typeof emptyLockfile>,
 *   provider: import("../provider.mjs").PackageProvider,
 *   opts?: object
 * }} params - Resolution parameters.
 * @returns {Promise<{lock: ReturnType<typeof emptyLockfile>, warnings: Array<object>, profile: object}>}
 *   Resolved Lockfile v3 data, diagnostic warnings, and profiling telemetry.
 */
export async function resolveGraph({ projectDir, manifest, prevLock = emptyLockfile(), provider, opts = {} }) {
  const tStart = performance.now();
  const absRoot = path.resolve(projectDir);
  const strategy = opts.strategy || manifest.resolution?.strategy || "highest";
  const strictPeers = opts.strictPeers ?? manifest.resolution?.strict_peers ?? false;
  const allowPrerelease = opts.allowPrerelease ?? manifest.resolution?.allow_prerelease ?? false;
  const singleVersion = opts.singleVersion ?? manifest.resolution?.single_version ?? false;
  const includeDev = !opts.prod;
  const upgradeAll = Boolean(opts.updateAll);
  const upgradePackages = opts.upgradePackages || new Set();
  const preciseTargets = opts.preciseTargets || new Map();

  const workspaceMembers = discoverWorkspaceMembers(
    absRoot,
    manifest.workspace?.members || [],
    manifest.workspace?.exclude || []
  );
  const workspaceByName = new Map(workspaceMembers.map((m) => [m.name, m]));
  const manifestHash = computeManifestHash(manifest, workspaceMembers);
  if (opts.linkWorkspace && workspaceMembers.length > 0) {
    linkWorkspaceMembers(absRoot, workspaceMembers);
  }

  const startStats = { ...provider.stats };
  let pinnedByRepo = null;
  let backtracks = 0;
  if (singleVersion) {
    const solved = await preSolveSingleVersion({
      manifest,
      workspaceMembers,
      provider,
      prevLock,
      opts,
      strategy,
      allowPrerelease,
    });
    pinnedByRepo = solved.pinnedByRepo;
    backtracks = solved.backtracks;
  }

  const globalConstraintsByRepo = new Map();
  let reconcilePasses = 0;
  const rootName = manifest.package.name || path.basename(absRoot);

  for (let pass = 0; pass < 4; pass++) {
    reconcilePasses++;
    const warnings = [];
    const counters = { graphEdges: 0, dedupeHits: 0, semverUnifications: 0, commitCollapses: 0, overridesApplied: 0 };
    const { nodesById, rootEdges, frontier } = await seedWorkspaceAndRoot({
      absRoot,
      rootName,
      manifest,
      workspaceMembers,
      provider,
      opts,
    });

    const ctx = {
      pass,
      absRoot,
      manifest,
      workspaceByName,
      provider,
      prevLock,
      opts,
      strategy,
      allowPrerelease,
      includeDev,
      upgradeAll,
      upgradePackages,
      preciseTargets,
      pinnedByRepo,
      globalConstraintsByRepo,
      materializedCache: new Map(),
      commitIndex: new Map(),
      nodesById,
      rootEdges,
      frontier,
      warnings,
      counters,
      expandedParents: new Set(),
      peerChecks: [],
      discoveredNarrowerConstraint: false,
    };

    while (frontier.length > 0) {
      const levelParents = frontier.splice(0, frontier.length);
      const rawRequests = collectFrontierRequests(ctx, levelParents);
      const remoteGroups = await partitionAndResolveLocals(ctx, rawRequests);
      await resolveAndMaterializeRemoteGroups(ctx, remoteGroups);
    }

    if (pass === 0 && ctx.discoveredNarrowerConstraint && !pinnedByRepo) {
      const bySource = new Map();
      for (const n of nodesById.values()) bySource.set(n.source, (bySource.get(n.source) || 0) + 1);
      if ([...bySource.values()].some((c) => c > 1)) continue;
    }

    verifyPeerChecks(ctx.peerChecks, rootEdges, nodesById, { strictPeers, allowPrerelease }, warnings);
    return finalizeResolution({
      rootName,
      manifest,
      manifestHash,
      strategy,
      rootEdges,
      nodesById,
      warnings,
      counters,
      reconcilePasses,
      backtracks,
      tStart,
      provider,
      startStats,
    });
  }
}
