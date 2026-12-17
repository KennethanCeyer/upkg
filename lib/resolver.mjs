/**
 * @fileoverview Transitive dependency graph resolver with SemVer range unification,
 * cross-depth reconciliation, nested multi-version isolation, cycle termination,
 * workspace monorepo unification, scoped overrides, optional/peer handling,
 * and Highest-Compatible vs Minimum Version Selection (MVS) strategies.
 */

import path from "node:path";

import { LOCKFILE_VERSION, emptyLockfile } from "./lockfile.mjs";
import {
  canonicalRemoteBase,
  computeManifestHash,
  discoverWorkspaceMembers,
  isLocalPathSpec,
  isRemoteSpec,
  isWorkspaceSpec,
  splitSpec,
} from "./manifest.mjs";
import {
  asciiCompare,
  constraintForLevel,
  intersectConstraints,
  isSemVerRange,
  parseSemVer,
  satisfies,
  selectVersion,
} from "./semver.mjs";

/**
 * Structured error thrown when dependency resolution encounters an unsatisfiable constraint,
 * missing package, strict peer violation, or frozen lockfile mismatch.
 */
export class ResolutionError extends Error {
  /**
   * Create a ResolutionError with diagnostic metadata.
   *
   * @param {string} message - Human-readable conflict description.
   * @param {{code?: string, packageName?: string, requesterChain?: string[], constraint?: string, available?: string[]}} [details={}] - Structured diagnostic context.
   */
  constructor(message, details = {}) {
    super(message);
    this.name = "ResolutionError";
    this.code = details.code || "ERESOLVE";
    this.details = details;
  }
}

/**
 * Find the most specific matching `[overrides]` rule for a dependency along a parent chain.
 * Supports global overrides (`"common"`), parent-scoped overrides (`"pkgB>common"`),
 * and deep chain selectors (`"app>pkgA>pkgB>common"`).
 *
 * @param {Record<string, string>} overrides - Manifest `[overrides]` table.
 * @param {string[]} ancestorNames - Chain of ancestor package names leading to the current parent.
 * @param {string} alias - Dependency name being resolved.
 * @returns {{key: string, value: string} | null} Longest matching override rule, or `null`.
 */
export function matchOverride(overrides, ancestorNames, alias) {
  if (!overrides || Object.keys(overrides).length === 0) return null;
  const chain = [...ancestorNames, alias];
  let best = null;
  let bestDepth = -1;

  for (const [selector, value] of Object.entries(overrides)) {
    const parts = selector
      .split(">")
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0 || parts[parts.length - 1] !== alias) continue;
    if (parts.length > chain.length) continue;

    let matches = true;
    for (let i = 0; i < parts.length; i++) {
      const chainIdx = chain.length - parts.length + i;
      if (parts[i] !== "*" && parts[i] !== chain[chainIdx]) {
        matches = false;
        break;
      }
    }
    if (matches && parts.length > bestDepth) {
      bestDepth = parts.length;
      best = { key: selector, value };
    }
  }
  return best;
}

/**
 * Build a deterministic lockfile node identifier for a resolved package instance.
 *
 * @param {{kind: string, canonRepo: string, ref: string, version: string, localRelPath?: string}} info - Resolved package metadata.
 * @returns {string} Canonical unique lockfile node ID.
 */
function buildNodeId(info) {
  if (info.kind === "workspace") {
    return `workspace:${info.localRelPath}`;
  }
  if (info.kind === "local") {
    return `path:${info.localRelPath}`;
  }
  const verToken = info.ref || (info.version ? `v${info.version}` : "HEAD");
  return `${info.canonRepo}@${verToken}`;
}

/**
 * Look up a previously locked version/ref for a `(parentId, alias, canonRepo)` tuple.
 *
 * @param {ReturnType<typeof emptyLockfile>} prevLock - Existing lockfile.
 * @param {string} parentId - Parent node ID (`"root"` for root manifest).
 * @param {string} alias - Dependency alias.
 * @param {string} canonRepo - Canonical repository key.
 * @returns {string} Locked ref/version if present and matching `canonRepo`, otherwise `""`.
 */
function findLockedRef(prevLock, parentId, alias, canonRepo) {
  if (!prevLock || !prevLock.exists) return "";
  let targetId = "";
  if (parentId === "root") {
    targetId =
      prevLock.root.dependencies[alias] ||
      prevLock.root.devDependencies[alias] ||
      prevLock.root.optionalDependencies[alias] ||
      prevLock.root.peerDependencies[alias] ||
      "";
  } else {
    const parentNode = prevLock.byId[parentId];
    if (parentNode) {
      targetId =
        parentNode.dependencies[alias] ||
        parentNode.optionalDependencies[alias] ||
        parentNode.peerDependencies[alias] ||
        "";
    }
  }
  if (targetId && prevLock.byId[targetId] && prevLock.byId[targetId].source === canonRepo) {
    return prevLock.byId[targetId].ref || prevLock.byId[targetId].version || "";
  }
  const fallback = prevLock.packages.find((p) => p.source === canonRepo && (p.ref || p.version));
  return fallback ? fallback.ref || fallback.version : "";
}

/**
 * Partition a set of SemVer constraints for the same repository into minimal compatible clusters.
 * Compatible constraints collapse onto a single shared version, while incompatible constraints
 * split into separate isolated version clusters.
 *
 * @param {Array<{constraint: string, lockedRef: string, pkgName: string, requesterChain: string[]}>} requests - Requests for one canonical repository.
 * @param {string[]} availableTags - Available SemVer tags sorted descending.
 * @param {{strategy: "highest" | "mvs", allowPrerelease: boolean, shouldUpgrade: boolean, upgradeLevel?: string, preciseTarget?: string}} opts - Selection options.
 * @returns {Array<{selectedTag: string, requests: Array<object>, unifiedCount: number}>}
 *   Resolved clusters assigning each request to a compatible tag.
 */
function clusterConstraints(requests, availableTags, opts) {
  const clusters = [];

  for (const req of requests) {
    const effectiveConstraint = opts.preciseTarget
      ? opts.preciseTarget
      : opts.shouldUpgrade && opts.upgradeLevel && req.lockedRef
        ? constraintForLevel(req.lockedRef, opts.upgradeLevel)
        : req.constraint || "*";

    const reqConstraints = [effectiveConstraint];
    if (opts.shouldUpgrade && opts.upgradeLevel && opts.upgradeLevel !== "major" && opts.upgradeLevel !== "latest" && req.constraint) {
      reqConstraints.push(req.constraint);
    }

    let merged = false;
    for (const cl of clusters) {
      const combined = [...cl.constraints, ...reqConstraints];
      const prefer = !opts.shouldUpgrade ? cl.preferRef || req.lockedRef : "";
      const candidate = selectVersion(availableTags, combined, {
        strategy: opts.strategy,
        allowPrerelease: opts.allowPrerelease,
        preferVersion: prefer,
      });
      if (candidate) {
        cl.constraints = combined;
        cl.selectedTag = candidate;
        if (!cl.preferRef && req.lockedRef) cl.preferRef = req.lockedRef;
        cl.requests.push(req);
        merged = true;
        break;
      }
    }

    if (!merged) {
      const prefer = !opts.shouldUpgrade ? req.lockedRef : "";
      const selected = selectVersion(availableTags, reqConstraints, {
        strategy: opts.strategy,
        allowPrerelease: opts.allowPrerelease,
        preferVersion: prefer,
      });
      if (!selected) {
        const chainStr = req.requesterChain.join(" -> ");
        throw new ResolutionError(
          `Cannot resolve ${req.pkgName}@${effectiveConstraint} requested by ${chainStr}: ` +
            `no available version satisfies '${effectiveConstraint}' (available: ${availableTags.join(", ") || "none"})`,
          {
            code: "ECONFLICT",
            packageName: req.pkgName,
            requesterChain: req.requesterChain,
            constraint: effectiveConstraint,
            available: availableTags,
          }
        );
      }
      clusters.push({
        constraints: reqConstraints,
        selectedTag: selected,
        preferRef: req.lockedRef,
        requests: [req],
      });
    }
  }

  return clusters.map((cl) => ({
    selectedTag: cl.selectedTag,
    requests: cl.requests,
    unifiedCount: Math.max(0, cl.requests.length - 1),
  }));
}

/**
 * Resolve the entire transitive dependency graph for a project or workspace root.
 *
 * @param {{
 *   projectDir: string,
 *   manifest: ReturnType<import("./manifest.mjs").parseManifest>,
 *   prevLock?: ReturnType<typeof emptyLockfile>,
 *   provider: import("./provider.mjs").PackageProvider,
 *   opts?: {
 *     offline?: boolean,
 *     prod?: boolean,
 *     updateAll?: boolean,
 *     upgradePackages?: Set<string>,
 *     upgradeLevel?: "patch" | "minor" | "major" | "latest",
 *     preciseTargets?: Map<string, string>,
 *     strategy?: "highest" | "mvs",
 *     strictPeers?: boolean,
 *     allowPrerelease?: boolean,
 *     skipIntegrity?: boolean
 *   }
 * }} params - Resolution parameters.
 * @returns {Promise<{
 *   lock: ReturnType<typeof emptyLockfile>,
 *   warnings: Array<{code: string, message: string, packageName?: string, parent?: string}>,
 *   profile: {
 *     resolveMs: number,
 *     graphEdges: number,
 *     uniquePackages: number,
 *     dedupeHits: number,
 *     semverUnifications: number,
 *     commitCollapses: number,
 *     multiVersionGroups: number,
 *     overridesApplied: number,
 *     reconcilePasses: number,
 *     remoteQueries: number,
 *     clones: number,
 *     cacheHits: number,
 *     casDedupeHits: number
 *   }
 * }>} Resolved Lockfile v3 data, diagnostic warnings, and profiling telemetry.
 */
export async function resolveGraph({ projectDir, manifest, prevLock = emptyLockfile(), provider, opts = {} }) {
  const tStart = performance.now();
  const absRoot = path.resolve(projectDir);
  const strategy = opts.strategy || manifest.resolution?.strategy || "highest";
  const strictPeers = opts.strictPeers ?? manifest.resolution?.strict_peers ?? false;
  const allowPrerelease = opts.allowPrerelease ?? manifest.resolution?.allow_prerelease ?? false;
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

  const startRemoteQueries = provider.stats.remoteQueries;
  const startClones = provider.stats.clones;
  const startCacheHits = provider.stats.cacheHits;
  const startCasDedupe = provider.stats.casDedupeHits;

  // Constraints gathered across all depths to support cross-depth reconciliation.
  const globalConstraintsByRepo = new Map();
  let finalResult = null;
  let reconcilePasses = 0;

  for (let pass = 0; pass < 4; pass++) {
    reconcilePasses++;
    const warnings = [];
    const nodesById = new Map();
    const commitIndex = new Map(); // `${canonRepo}#${commit}` -> nodeId
    const materializedCache = new Map();
    const rootEdges = {
      dependencies: {},
      devDependencies: {},
      optionalDependencies: {},
      peerDependencies: {},
      workspaceMembers: {},
    };

    let graphEdges = 0;
    let dedupeHits = 0;
    let semverUnifications = 0;
    let commitCollapses = 0;
    let overridesApplied = 0;

    // Seed workspace member nodes as first-class lockfile entries.
    const frontier = [];
    const rootName = manifest.package.name || path.basename(absRoot);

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
      const node = {
        id,
        name: member.name,
        source: `workspace:${member.relPath}`,
        ref: member.manifest.package.version || "0.1.0",
        version: member.manifest.package.version || "0.1.0",
        commit: "",
        integrity: mat.integrity,
        path: member.absPath,
        scope: "workspace",
        direct: true,
        overridden: false,
        optional: false,
        dependencies: {},
        optionalDependencies: {},
        peerDependencies: {},
      };
      nodesById.set(id, node);
      rootEdges.workspaceMembers[member.name] = id;
      frontier.push({
        parentId: id,
        parentDir: member.absPath,
        ancestorNames: [rootName, member.name],
        manifest: member.manifest,
        isRootOrWorkspace: true,
      });
    }

    frontier.unshift({
      parentId: "root",
      parentDir: absRoot,
      ancestorNames: [rootName],
      manifest,
      isRootOrWorkspace: true,
    });

    const expandedParents = new Set();
    const peerChecks = [];
    let discoveredNarrowerConstraint = false;

    while (frontier.length > 0) {
      const levelParents = frontier.splice(0, frontier.length);
      const rawRequests = [];

      for (const parent of levelParents) {
        if (expandedParents.has(parent.parentId)) continue;
        expandedParents.add(parent.parentId);

        const sectionPairs = [["prod", parent.manifest.dependencies || {}]];
        if (parent.isRootOrWorkspace && includeDev) {
          sectionPairs.push(["dev", parent.manifest.dev || {}]);
          sectionPairs.push(["build", parent.manifest.build || {}]);
        }
        sectionPairs.push(["optional", parent.manifest.optional || {}]);

        // Record peer dependency requirements for post-resolution verification.
        for (const [peerName, peerSpec] of Object.entries(parent.manifest.peer || {})) {
          if (parent.parentId === "root") {
            sectionPairs.push(["peer", { [peerName]: peerSpec }]);
          } else {
            peerChecks.push({
              parentId: parent.parentId,
              parentName: parent.ancestorNames[parent.ancestorNames.length - 1],
              ancestorNames: parent.ancestorNames,
              peerName,
              peerSpec,
            });
          }
        }

        for (const [scope, depMap] of sectionPairs) {
          for (const alias of Object.keys(depMap).sort(asciiCompare)) {
            graphEdges++;
            let rawSpec = depMap[alias];
            let overridden = false;

            // Expand `workspace:*` or `[workspace.dependencies]` inheritance.
            if (isWorkspaceSpec(rawSpec)) {
              const wsConstraint = rawSpec.slice("workspace:".length).trim() || "*";
              if (workspaceByName.has(alias)) {
                const targetMember = workspaceByName.get(alias);
                const memberVer = targetMember.manifest.package.version || "0.1.0";
                if (
                  wsConstraint !== "*" &&
                  wsConstraint !== "^" &&
                  wsConstraint !== "~" &&
                  !satisfies(memberVer, wsConstraint, { allowPrerelease })
                ) {
                  throw new ResolutionError(
                    `Workspace member '${alias}@${memberVer}' does not satisfy '${rawSpec}' requested by '${parent.parentId}'`,
                    { code: "EWORKSPACE", packageName: alias, constraint: wsConstraint }
                  );
                }
                const targetId = buildNodeId({ kind: "workspace", localRelPath: targetMember.relPath });
                recordEdge(parent.parentId, scope, alias, targetId, rootEdges, nodesById);
                dedupeHits++;
                continue;
              }
              if (manifest.workspace?.dependencies?.[alias]) {
                rawSpec = manifest.workspace.dependencies[alias];
              } else {
                throw new ResolutionError(
                  `Workspace dependency '${alias}' (${rawSpec}) not found in [workspace.members] or [workspace.dependencies]`,
                  { code: "EWORKSPACE", packageName: alias }
                );
              }
            }

            // Apply matching `[overrides]` rule (longest scoped selector wins).
            const ov = matchOverride(manifest.overrides, parent.ancestorNames, alias);
            if (ov) {
              overridden = true;
              overridesApplied++;
              if (isLocalPathSpec(ov.value) || isRemoteSpec(ov.value)) {
                rawSpec = ov.value;
              } else {
                const { base } = splitSpec(rawSpec);
                rawSpec = `${base || alias}@${ov.value}`;
              }
            }

            rawRequests.push({
              parentId: parent.parentId,
              parentDir: parent.parentDir,
              ancestorNames: parent.ancestorNames,
              requesterChain: [...parent.ancestorNames, alias],
              alias,
              scope,
              optional: scope === "optional",
              rawSpec,
              overridden,
              direct: parent.parentId === "root",
            });
          }
        }
      }

      // Normalize each request into a local path or canonical remote/registry target.
      const remoteGroups = new Map();

      for (const req of rawRequests) {
        if (isLocalPathSpec(req.rawSpec)) {
          const baseDir = req.overridden ? absRoot : req.parentDir;
          const absTarget = path.resolve(baseDir, req.rawSpec);
          const relFromRoot = path.relative(absRoot, absTarget).replace(/\\/g, "/");
          const id = buildNodeId({ kind: "local", localRelPath: relFromRoot });

          if (nodesById.has(id)) {
            dedupeHits++;
            recordEdge(req.parentId, req.scope, req.alias, id, rootEdges, nodesById);
            continue;
          }

          try {
            const mat = await provider.materializePackage(
              {
                kind: "local",
                name: req.alias,
                repoUrl: "",
                canonRepo: `path:${relFromRoot}`,
                ref: "",
                localPath: absTarget,
              },
              { offline: opts.offline, skipIntegrity: opts.skipIntegrity }
            );
            const node = {
              id,
              name: mat.manifest.package.name || req.alias,
              source: `path:${relFromRoot}`,
              ref: mat.manifest.package.version || "0.1.0",
              version: mat.manifest.package.version || "0.1.0",
              commit: "",
              integrity: mat.integrity,
              path: absTarget,
              scope: req.scope,
              direct: req.direct,
              overridden: req.overridden,
              optional: req.optional,
              dependencies: {},
              optionalDependencies: {},
              peerDependencies: {},
            };
            nodesById.set(id, node);
            recordEdge(req.parentId, req.scope, req.alias, id, rootEdges, nodesById);
            frontier.push({
              parentId: id,
              parentDir: absTarget,
              ancestorNames: [...req.ancestorNames, node.name],
              manifest: mat.manifest,
              isRootOrWorkspace: false,
            });
          } catch (err) {
            if (req.optional) {
              warnings.push({
                code: "OPTIONAL_SKIPPED",
                packageName: req.alias,
                parent: req.parentId,
                message: `Skipped optional local dependency '${req.alias}': ${err.message}`,
              });
              continue;
            }
            throw err;
          }
          continue;
        }

        // Remote Git or sparse registry package.
        const { base, ref } = splitSpec(req.rawSpec);
        let repoUrl = base;
        let canonRepo = "";
        let registryName = "";
        let kind = "git";

        if (!isRemoteSpec(base)) {
          kind = "registry";
          registryName = base.toLowerCase();
          const regMeta = await provider.lookupRegistry(registryName, { offline: opts.offline });
          if (regMeta && regMeta.repo) {
            repoUrl = regMeta.repo;
            canonRepo = canonicalRemoteBase(regMeta.repo);
          } else {
            // Offline fallback via previous lockfile if available.
            const prevNode = prevLock.packages.find((p) => p.name.toLowerCase() === registryName);
            if (prevNode && prevNode.source) {
              repoUrl = prevNode.source;
              canonRepo = prevNode.source;
            } else if (req.optional) {
              warnings.push({
                code: "OPTIONAL_SKIPPED",
                packageName: req.alias,
                parent: req.parentId,
                message: `Skipped optional dependency '${req.alias}': not found in registry`,
              });
              continue;
            } else {
              throw new ResolutionError(`Package '${base}' not found in upkg registry`, {
                code: "ENOTFOUND",
                packageName: base,
                requesterChain: req.requesterChain,
              });
            }
          }
        } else {
          canonRepo = canonicalRemoteBase(base);
        }

        const lockedRef = findLockedRef(prevLock, req.parentId, req.alias, canonRepo);
        if (!remoteGroups.has(canonRepo)) remoteGroups.set(canonRepo, []);
        remoteGroups.get(canonRepo).push({
          ...req,
          kind,
          repoUrl,
          canonRepo,
          registryName,
          constraint: ref || "*",
          rawRef: ref,
          lockedRef,
          pkgName: req.alias,
        });
      }

      // Resolve each canonical repository group into unified or isolated clusters.
      for (const [canonRepo, groupReqs] of remoteGroups) {
        const first = groupReqs[0];
        const anyNonSemverRef = groupReqs.some(
          (r) => r.rawRef && !isSemVerRange(r.rawRef) && !parseSemVer(r.rawRef)
        );
        const anyEmptyBranch = groupReqs.some((r) => !r.rawRef && first.kind === "git");

        const shouldUpgrade =
          upgradeAll || groupReqs.some((r) => upgradePackages.has(r.alias) || upgradePackages.has(r.registryName));
        const preciseTarget =
          preciseTargets.get(first.alias) || preciseTargets.get(first.registryName) || "";

        let clusters = [];

        if (anyNonSemverRef || anyEmptyBranch) {
          // Branch / commit / non-SemVer tag resolution.
          for (const r of groupReqs) {
            clusters.push({
              selectedTag: r.rawRef || "",
              requests: [r],
              unifiedCount: 0,
            });
          }
        } else {
          // Track global constraints across passes for cross-depth SemVer reconciliation.
          if (!globalConstraintsByRepo.has(canonRepo)) {
            globalConstraintsByRepo.set(canonRepo, new Set());
          }
          const knownSet = globalConstraintsByRepo.get(canonRepo);
          const beforeSize = knownSet.size;
          for (const r of groupReqs) {
            knownSet.add(r.constraint);
          }
          if (pass === 0 && knownSet.size > beforeSize && beforeSize > 0) {
            discoveredNarrowerConstraint = true;
          }

          // Lockfile-first fast path: if every request in this group already has a locked version
          // satisfying its constraint (single-version OR multi-version isolated clusters) and no
          // upgrade is requested, reuse those exact clusters with zero remote tag queries!
          let fastClusters = null;
          if (!shouldUpgrade && !preciseTarget && prevLock.exists) {
            const allHaveSatisfiedLock = groupReqs.every(
              (r) => r.lockedRef && satisfies(r.lockedRef, r.constraint, { allowPrerelease })
            );
            if (allHaveSatisfiedLock) {
              const byLockedTag = new Map();
              for (const r of groupReqs) {
                if (!byLockedTag.has(r.lockedRef)) byLockedTag.set(r.lockedRef, []);
                byLockedTag.get(r.lockedRef).push(r);
              }
              const extraGlobal = [...knownSet];
              const compatibleAll = [...byLockedTag.keys()].every((cand) =>
                extraGlobal.some((c) => satisfies(cand, c, { allowPrerelease }))
              );
              if (compatibleAll) {
                fastClusters = [...byLockedTag.entries()].map(([selectedTag, reqs]) => ({
                  selectedTag,
                  requests: reqs,
                  unifiedCount: Math.max(0, reqs.length - 1),
                }));
              }
            }
          }

          if (fastClusters) {
            clusters = fastClusters;
          } else {
            let availableTags = await provider.listTags(first.repoUrl, canonRepo, {
              offline: opts.offline,
              registryName: first.registryName,
            });
            // When direct Git edges request explicit tags not listed in sparse registry metadata,
            // merge actual Git tags from the repository so exact tag aliases resolve cleanly.
            const needsGitTags = groupReqs.some(
              (r) => r.kind === "git" && r.rawRef && !isSemVerRange(r.rawRef) && !availableTags.includes(r.rawRef)
            );
            if (needsGitTags) {
              provider.tagCache.delete(canonRepo);
              const gitTags = await provider.listTags(first.repoUrl, canonRepo, {
                offline: opts.offline,
                registryName: "",
              });
              availableTags = [...new Set([...availableTags, ...gitTags])];
            }

            // Include previously discovered cross-depth constraints when reconciling pass >= 1.
            const enrichedReqs =
              pass > 0
                ? groupReqs.map((r) => {
                    const compatible = [...knownSet].filter((c) => {
                      return intersectConstraints(availableTags, [r.constraint, c], { allowPrerelease }).length > 0;
                    });
                    return { ...r, constraint: compatible.join(",") || r.constraint };
                  })
                : groupReqs;

            try {
              clusters = clusterConstraints(enrichedReqs, availableTags, {
                strategy,
                allowPrerelease,
                shouldUpgrade,
                upgradeLevel: opts.upgradeLevel,
                preciseTarget,
              });
            } catch (err) {
              if (groupReqs.every((r) => r.optional)) {
                for (const r of groupReqs) {
                  warnings.push({
                    code: "OPTIONAL_SKIPPED",
                    packageName: r.alias,
                    parent: r.parentId,
                    message: `Skipped optional dependency '${r.alias}': ${err.message}`,
                  });
                }
                continue;
              }
              throw err;
            }
          }
        }

        for (const cluster of clusters) {
          semverUnifications += cluster.unifiedCount;
          const rep = cluster.requests[0];
          const chosenRef = cluster.selectedTag;
          const cacheKey = `${canonRepo}@${chosenRef || "HEAD"}`;

          let mat;
          try {
            if (materializedCache.has(cacheKey)) {
              mat = materializedCache.get(cacheKey);
            } else {
              mat = await provider.materializePackage(
                {
                  kind: rep.kind,
                  name: rep.alias,
                  repoUrl: rep.repoUrl,
                  canonRepo,
                  ref: chosenRef,
                  registryName: rep.registryName,
                },
                {
                  offline: opts.offline,
                  update: shouldUpgrade,
                  skipIntegrity: opts.skipIntegrity,
                }
              );
              materializedCache.set(cacheKey, mat);
            }
          } catch (err) {
            if (cluster.requests.every((r) => r.optional)) {
              for (const r of cluster.requests) {
                warnings.push({
                  code: "OPTIONAL_SKIPPED",
                  packageName: r.alias,
                  parent: r.parentId,
                  message: `Skipped optional dependency '${r.alias}': ${err.message}`,
                });
              }
              continue;
            }
            throw err;
          }

          // Commit SHA collapse: if an already-materialized node from the same repo has the exact same commit SHA,
          // merge onto that node so duplicate checkouts & modules are eliminated!
          let nodeId = "";
          if (mat.commit) {
            const commitKey = `${canonRepo}#${mat.commit}`;
            if (commitIndex.has(commitKey)) {
              nodeId = commitIndex.get(commitKey);
              commitCollapses++;
            }
          }

          if (!nodeId) {
            const sv = parseSemVer(chosenRef);
            const versionStr = sv ? sv.normalized : mat.manifest.package.version || chosenRef || "0.0.0";
            nodeId = buildNodeId({
              kind: rep.kind,
              canonRepo,
              ref: chosenRef,
              version: versionStr,
            });
            if (mat.commit) {
              commitIndex.set(`${canonRepo}#${mat.commit}`, nodeId);
            }

            if (!nodesById.has(nodeId)) {
              const node = {
                id: nodeId,
                name: mat.manifest.package.name || rep.alias,
                source: canonRepo,
                ref: chosenRef || "HEAD",
                version: versionStr,
                commit: mat.commit,
                integrity: mat.integrity,
                path: mat.dirPath,
                scope: cluster.requests.some((r) => r.scope === "prod") ? "prod" : rep.scope,
                direct: cluster.requests.some((r) => r.direct),
                overridden: cluster.requests.some((r) => r.overridden),
                optional: cluster.requests.every((r) => r.optional),
                dependencies: {},
                optionalDependencies: {},
                peerDependencies: {},
              };
              nodesById.set(nodeId, node);
              frontier.push({
                parentId: nodeId,
                parentDir: mat.dirPath,
                ancestorNames: [...rep.ancestorNames, node.name],
                manifest: mat.manifest,
                isRootOrWorkspace: false,
              });
            } else {
              dedupeHits++;
            }
          }

          for (const r of cluster.requests) {
            recordEdge(r.parentId, r.scope, r.alias, nodeId, rootEdges, nodesById);
            if (r.direct) nodesById.get(nodeId).direct = true;
            if (r.overridden) nodesById.get(nodeId).overridden = true;
          }
        }
      }
    }

    // Check if cross-depth constraints were discovered that can collapse multiple instances into fewer versions.
    if (pass === 0 && discoveredNarrowerConstraint) {
      let needsReconcile = false;
      const bySource = new Map();
      for (const n of nodesById.values()) {
        if (!bySource.has(n.source)) bySource.set(n.source, []);
        bySource.get(n.source).push(n);
      }
      for (const list of bySource.values()) {
        if (list.length > 1) {
          needsReconcile = true;
          break;
        }
      }
      if (needsReconcile) continue;
    }

    // Verify peer dependencies against root / ancestor resolved edges.
    for (const pc of peerChecks) {
      const parentNode = nodesById.get(pc.parentId);
      const { ref: peerConstraint } = splitSpec(pc.peerSpec);
      const expectedConstraint = peerConstraint || pc.peerSpec;
      const rootTargetId =
        rootEdges.dependencies[pc.peerName] ||
        rootEdges.peerDependencies[pc.peerName] ||
        rootEdges.devDependencies[pc.peerName] ||
        rootEdges.workspaceMembers[pc.peerName] ||
        "";
      const resolvedPeer = rootTargetId ? nodesById.get(rootTargetId) : null;

      if (!resolvedPeer) {
        const msg = `Peer dependency '${pc.peerName}@${expectedConstraint}' required by '${pc.parentName}' is not installed at root`;
        if (strictPeers) {
          throw new ResolutionError(msg, {
            code: "EPEERMISSING",
            packageName: pc.peerName,
            constraint: expectedConstraint,
          });
        }
        warnings.push({ code: "PEER_MISSING", packageName: pc.peerName, parent: pc.parentId, message: msg });
      } else {
        if (parentNode) parentNode.peerDependencies[pc.peerName] = resolvedPeer.id;
        if (expectedConstraint && expectedConstraint !== "*" && !satisfies(resolvedPeer.version, expectedConstraint, { allowPrerelease })) {
          const msg = `Peer dependency '${pc.peerName}@${expectedConstraint}' required by '${pc.parentName}' conflicts with installed '${resolvedPeer.name}@${resolvedPeer.version}'`;
          if (strictPeers) {
            throw new ResolutionError(msg, {
              code: "EPEERCONFLICT",
              packageName: pc.peerName,
              constraint: expectedConstraint,
              available: [resolvedPeer.version],
            });
          }
          warnings.push({ code: "PEER_CONFLICT", packageName: pc.peerName, parent: pc.parentId, message: msg });
        }
      }
    }

    const packages = [...nodesById.values()].sort((a, b) => asciiCompare(a.id, b.id));
    const byId = {};
    const nameCounts = new Map();
    for (const pkg of packages) {
      byId[pkg.id] = pkg;
      nameCounts.set(pkg.name, (nameCounts.get(pkg.name) || 0) + 1);
    }
    const multiVersionGroups = [...nameCounts.values()].filter((c) => c > 1).length;

    const lock = {
      exists: true,
      version: LOCKFILE_VERSION,
      manifestHash,
      strategy,
      root: {
        name: rootName,
        version: manifest.package.version || "0.1.0",
        dependencies: rootEdges.dependencies,
        devDependencies: rootEdges.devDependencies,
        optionalDependencies: rootEdges.optionalDependencies,
        peerDependencies: rootEdges.peerDependencies,
        workspaceMembers: rootEdges.workspaceMembers,
      },
      overrides: { ...(manifest.overrides || {}) },
      packages,
      byId,
    };

    finalResult = {
      lock,
      warnings,
      profile: {
        resolveMs: Number((performance.now() - tStart).toFixed(2)),
        graphEdges,
        uniquePackages: packages.length,
        dedupeHits,
        semverUnifications,
        commitCollapses,
        multiVersionGroups,
        overridesApplied,
        reconcilePasses,
        remoteQueries: provider.stats.remoteQueries - startRemoteQueries,
        clones: provider.stats.clones - startClones,
        cacheHits: provider.stats.cacheHits - startCacheHits,
        casDedupeHits: provider.stats.casDedupeHits - startCasDedupe,
      },
    };
    break;
  }

  return finalResult;
}

/**
 * Attach a resolved edge from `parentId` to `targetId` under the appropriate dependency group.
 *
 * @param {string} parentId - Owning parent node ID (`"root"` or package node ID).
 * @param {string} scope - Dependency scope (`"prod"`, `"dev"`, `"optional"`, `"peer"`, `"build"`).
 * @param {string} alias - Import alias name.
 * @param {string} targetId - Resolved target lockfile node ID.
 * @param {{dependencies: Record<string, string>, devDependencies: Record<string, string>, optionalDependencies: Record<string, string>, peerDependencies: Record<string, string>}} rootEdges - Root edge buckets.
 * @param {Map<string, object>} nodesById - Map of all package nodes.
 * @returns {void}
 */
function recordEdge(parentId, scope, alias, targetId, rootEdges, nodesById) {
  if (parentId === "root") {
    if (scope === "dev" || scope === "build") rootEdges.devDependencies[alias] = targetId;
    else if (scope === "optional") rootEdges.optionalDependencies[alias] = targetId;
    else if (scope === "peer") rootEdges.peerDependencies[alias] = targetId;
    else rootEdges.dependencies[alias] = targetId;
    return;
  }
  const parent = nodesById.get(parentId);
  if (!parent) return;
  if (scope === "optional") parent.optionalDependencies[alias] = targetId;
  else if (scope === "peer") parent.peerDependencies[alias] = targetId;
  else parent.dependencies[alias] = targetId;
}
