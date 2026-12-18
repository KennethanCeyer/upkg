/**
 * @fileoverview Frontier expansion, local path materialization, remote repository clustering,
 * and concurrent package node materialization for the `upkg` graph resolver.
 */

import path from "node:path";

import {
  canonicalRemoteBase,
  isLocalPathSpec,
  isRemoteSpec,
  isWorkspaceSpec,
  splitSpec,
} from "../manifest.mjs";
import { asciiCompare, intersectConstraints, isSemVerRange, parseSemVer, satisfies } from "../semver.mjs";
import { ResolutionError } from "./conflict.mjs";
import {
  buildNodeId,
  clusterConstraints,
  expandManifestFeatures,
  findLockedRef,
  matchOverride,
  recordEdge,
} from "./helpers.mjs";

/**
 * Collect normalized dependency requests for one BFS frontier level, expanding workspace protocols,
 * `[features]` optional activations, and `[overrides]`.
 *
 * @param {object} ctx - Pass context.
 * @param {Array<object>} levelParents - Frontier parent descriptors at the current BFS depth.
 * @returns {Array<object>} Normalized dependency request records.
 */
export function collectFrontierRequests(ctx, levelParents) {
  const { manifest, workspaceByName, rootEdges, nodesById, expandedParents, peerChecks, includeDev, allowPrerelease } = ctx;
  const rawRequests = [];

  for (const parent of levelParents) {
    if (expandedParents.has(parent.parentId)) continue;
    expandedParents.add(parent.parentId);

    const featState = expandManifestFeatures(parent.manifest, parent.features || [], parent.defaultFeatures !== false);
    const parentNode = nodesById.get(parent.parentId);
    if (parentNode && featState.enabled.length > 0) {
      parentNode.features = [...new Set([...(parentNode.features || []), ...featState.enabled])].sort(asciiCompare);
    }

    const sectionPairs = [["prod", parent.manifest.dependencies || {}]];
    if (parent.isRootOrWorkspace && includeDev) {
      sectionPairs.push(["dev", parent.manifest.dev || {}], ["build", parent.manifest.build || {}]);
    }
    sectionPairs.push(["optional", parent.manifest.optional || {}]);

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
        ctx.counters.graphEdges++;
        let rawSpec = depMap[alias];
        let overridden = false;
        const effectiveScope = scope === "optional" && featState.activatedOptionals.has(alias) ? "prod" : scope;

        if (isWorkspaceSpec(rawSpec)) {
          const wsConstraint = rawSpec.slice("workspace:".length).trim() || "*";
          if (workspaceByName.has(alias)) {
            const targetMember = workspaceByName.get(alias);
            const memberVer = targetMember.manifest.package.version || "0.1.0";
            if (wsConstraint !== "*" && wsConstraint !== "^" && wsConstraint !== "~" && !satisfies(memberVer, wsConstraint, { allowPrerelease })) {
              throw new ResolutionError(
                `Workspace member '${alias}@${memberVer}' does not satisfy '${rawSpec}' requested by '${parent.parentId}'`,
                { code: "EWORKSPACE", packageName: alias, constraint: wsConstraint }
              );
            }
            recordEdge(parent.parentId, effectiveScope, alias, buildNodeId({ kind: "workspace", localRelPath: targetMember.relPath }), rootEdges, nodesById);
            ctx.counters.dedupeHits++;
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

        const ov = matchOverride(manifest.overrides, parent.ancestorNames, alias);
        if (ov) {
          overridden = true;
          ctx.counters.overridesApplied++;
          rawSpec = isLocalPathSpec(ov.value) || isRemoteSpec(ov.value) ? ov.value : `${splitSpec(rawSpec).base || alias}@${ov.value}`;
        }

        rawRequests.push({
          parentId: parent.parentId,
          parentDir: parent.parentDir,
          ancestorNames: parent.ancestorNames,
          requesterChain: [...parent.ancestorNames, alias],
          alias,
          scope: effectiveScope,
          optional: effectiveScope === "optional",
          rawSpec,
          overridden,
          direct: parent.parentId === "root",
          features: [...(parent.manifest.meta?.features?.[alias] || []), ...(featState.depFeatures[alias] || [])],
          defaultFeatures: parent.manifest.meta?.defaultFeatures?.[alias] !== false,
        });
      }
    }
  }
  return rawRequests;
}

/**
 * Materialize a single local filesystem path dependency and push it onto the BFS frontier.
 *
 * @param {object} ctx - Pass context.
 * @param {object} req - Local dependency request.
 * @returns {Promise<void>}
 */
async function materializeLocalRequest(ctx, req) {
  const { absRoot, provider, opts, nodesById, rootEdges, frontier, warnings } = ctx;
  const baseDir = req.overridden ? absRoot : req.parentDir;
  const absTarget = path.resolve(baseDir, req.rawSpec);
  const relFromRoot = path.relative(absRoot, absTarget).replace(/\\/g, "/");
  const id = buildNodeId({ kind: "local", localRelPath: relFromRoot });

  if (nodesById.has(id)) {
    ctx.counters.dedupeHits++;
    recordEdge(req.parentId, req.scope, req.alias, id, rootEdges, nodesById);
    return;
  }

  try {
    const mat = await provider.materializePackage(
      { kind: "local", name: req.alias, repoUrl: "", canonRepo: `path:${relFromRoot}`, ref: "", localPath: absTarget },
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
      integritySha512: mat.integritySha512 || "",
      path: absTarget,
      license: mat.license || "",
      scope: req.scope,
      direct: req.direct,
      overridden: req.overridden,
      optional: req.optional,
      features: [],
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
      features: req.features,
      defaultFeatures: req.defaultFeatures,
    });
  } catch (err) {
    if (req.optional) {
      warnings.push({
        code: "OPTIONAL_SKIPPED",
        packageName: req.alias,
        parent: req.parentId,
        message: `Skipped optional local dependency '${req.alias}': ${err.message}`,
      });
      return;
    }
    throw err;
  }
}

/**
 * Partition frontier requests into materialized local path nodes and canonical remote repository groups.
 *
 * @param {object} ctx - Pass context.
 * @param {Array<object>} rawRequests - Requests collected at the current BFS level.
 * @returns {Promise<Map<string, Array<object>>>} Remote/registry request groups keyed by canonical repo.
 */
export async function partitionAndResolveLocals(ctx, rawRequests) {
  const { provider, prevLock, opts, warnings } = ctx;
  const remoteGroups = new Map();

  const shortNames = rawRequests
    .filter((r) => !isLocalPathSpec(r.rawSpec))
    .map((r) => splitSpec(r.rawSpec).base)
    .filter((b) => b && !isRemoteSpec(b));
  if (shortNames.length > 0) {
    await provider.prefetchRegistry(shortNames, { offline: opts.offline });
  }

  for (const req of rawRequests) {
    if (isLocalPathSpec(req.rawSpec)) {
      await materializeLocalRequest(ctx, req);
      continue;
    }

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
  return remoteGroups;
}

/**
 * Determine resolved version clusters for a single canonical remote repository group.
 *
 * @param {object} ctx - Pass context.
 * @param {string} canonRepo - Canonical repository identifier.
 * @param {Array<object>} groupReqs - Requests targeting `canonRepo`.
 * @param {boolean} shouldUpgrade - Whether an upgrade is requested for this group.
 * @returns {Promise<Array<{selectedTag: string, requests: Array<object>, unifiedCount: number}>>}
 *   Resolved clusters (empty if all optional requests were skipped).
 */
async function resolveGroupClusters(ctx, canonRepo, groupReqs, shouldUpgrade) {
  const { pass, provider, prevLock, opts, strategy, allowPrerelease, preciseTargets, pinnedByRepo, globalConstraintsByRepo, warnings } = ctx;
  const first = groupReqs[0];
  const anyNonSemverRef = groupReqs.some((r) => r.rawRef && !isSemVerRange(r.rawRef) && !parseSemVer(r.rawRef));
  const anyEmptyBranch = groupReqs.some((r) => !r.rawRef && first.kind === "git");
  const preciseTarget = preciseTargets.get(first.alias) || preciseTargets.get(first.registryName) || "";

  if (pinnedByRepo && pinnedByRepo.has(canonRepo)) {
    return [{ selectedTag: pinnedByRepo.get(canonRepo), requests: groupReqs, unifiedCount: Math.max(0, groupReqs.length - 1) }];
  }
  if (anyNonSemverRef || anyEmptyBranch) {
    return groupReqs.map((r) => ({ selectedTag: r.rawRef || "", requests: [r], unifiedCount: 0 }));
  }

  if (!globalConstraintsByRepo.has(canonRepo)) globalConstraintsByRepo.set(canonRepo, new Set());
  const knownSet = globalConstraintsByRepo.get(canonRepo);
  const beforeSize = knownSet.size;
  for (const r of groupReqs) knownSet.add(r.constraint);
  if (pass === 0 && knownSet.size > beforeSize && beforeSize > 0) ctx.discoveredNarrowerConstraint = true;

  if (!shouldUpgrade && !preciseTarget && prevLock.exists) {
    const allSatisfied = groupReqs.every((r) => r.lockedRef && satisfies(r.lockedRef, r.constraint, { allowPrerelease }));
    if (allSatisfied) {
      const byLocked = new Map();
      for (const r of groupReqs) {
        if (!byLocked.has(r.lockedRef)) byLocked.set(r.lockedRef, []);
        byLocked.get(r.lockedRef).push(r);
      }
      const extraGlobal = [...knownSet];
      if ([...byLocked.keys()].every((cand) => extraGlobal.some((c) => satisfies(cand, c, { allowPrerelease })))) {
        return [...byLocked.entries()].map(([selectedTag, reqs]) => ({
          selectedTag,
          requests: reqs,
          unifiedCount: Math.max(0, reqs.length - 1),
        }));
      }
    }
  }

  let availableTags = await provider.listTags(first.repoUrl, canonRepo, {
    offline: opts.offline,
    registryName: first.registryName,
  });
  const needsGitTags = groupReqs.some(
    (r) => r.kind === "git" && r.rawRef && !isSemVerRange(r.rawRef) && !availableTags.includes(r.rawRef)
  );
  if (needsGitTags) {
    provider.tagCache.delete(canonRepo);
    const gitTags = await provider.listTags(first.repoUrl, canonRepo, { offline: opts.offline, registryName: "" });
    availableTags = [...new Set([...availableTags, ...gitTags])];
  }
  const enrichedReqs =
    pass > 0
      ? groupReqs.map((r) => {
          const compat = [...knownSet].filter(
            (c) => intersectConstraints(availableTags, [r.constraint, c], { allowPrerelease }).length > 0
          );
          return { ...r, constraint: compat.join(",") || r.constraint };
        })
      : groupReqs;

  try {
    return clusterConstraints(enrichedReqs, availableTags, {
      strategy,
      allowPrerelease,
      shouldUpgrade,
      upgradeLevel: opts.upgradeLevel,
      preciseTarget,
      yankedSet: provider.getYankedVersions(canonRepo, first.registryName),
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
      return [];
    }
    throw err;
  }
}

/**
 * Materialize resolved clusters for a canonical repo and attach resulting nodes and edges to the graph.
 *
 * @param {object} ctx - Pass context.
 * @param {string} canonRepo - Canonical repository key.
 * @param {Array<object>} clusters - Version clusters to materialize.
 * @param {boolean} shouldUpgrade - Whether upgrade mode is active.
 * @returns {Promise<void>}
 */
async function materializeClusters(ctx, canonRepo, clusters, shouldUpgrade) {
  const { provider, opts, materializedCache, commitIndex, nodesById, rootEdges, frontier, warnings } = ctx;

  for (const cluster of clusters) {
    ctx.counters.semverUnifications += cluster.unifiedCount;
    const rep = cluster.requests[0];
    const chosenRef = cluster.selectedTag;
    const cacheKey = `${canonRepo}@${chosenRef || "HEAD"}`;

    let mat;
    try {
      if (materializedCache.has(cacheKey)) {
        mat = materializedCache.get(cacheKey);
      } else {
        mat = await provider.materializePackage(
          { kind: rep.kind, name: rep.alias, repoUrl: rep.repoUrl, canonRepo, ref: chosenRef, registryName: rep.registryName },
          { offline: opts.offline, update: shouldUpgrade, skipIntegrity: opts.skipIntegrity }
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

    let nodeId = "";
    if (mat.commit) {
      const commitKey = `${canonRepo}#${mat.commit}`;
      if (commitIndex.has(commitKey)) {
        nodeId = commitIndex.get(commitKey);
        ctx.counters.commitCollapses++;
      }
    }
    if (!nodeId) {
      const sv = parseSemVer(chosenRef);
      const versionStr = sv ? sv.normalized : mat.manifest.package.version || chosenRef || "0.0.0";
      nodeId = buildNodeId({ kind: rep.kind, canonRepo, ref: chosenRef, version: versionStr });
      if (mat.commit) commitIndex.set(`${canonRepo}#${mat.commit}`, nodeId);

      if (!nodesById.has(nodeId)) {
        const allReqFeats = [...new Set(cluster.requests.flatMap((r) => r.features || []))].sort(asciiCompare);
        const node = {
          id: nodeId,
          name: mat.manifest.package.name || rep.alias,
          source: canonRepo,
          ref: chosenRef || "HEAD",
          version: versionStr,
          commit: mat.commit,
          integrity: mat.integrity,
          integritySha512: mat.integritySha512 || "",
          path: mat.dirPath,
          license: mat.license || "",
          scope: cluster.requests.some((r) => r.scope === "prod") ? "prod" : rep.scope,
          direct: cluster.requests.some((r) => r.direct),
          overridden: cluster.requests.some((r) => r.overridden),
          optional: cluster.requests.every((r) => r.optional),
          features: allReqFeats,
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
          features: allReqFeats,
          defaultFeatures: cluster.requests.some((r) => r.defaultFeatures !== false),
        });
      } else {
        ctx.counters.dedupeHits++;
      }
    }

    for (const r of cluster.requests) {
      recordEdge(r.parentId, r.scope, r.alias, nodeId, rootEdges, nodesById);
      if (r.direct) nodesById.get(nodeId).direct = true;
      if (r.overridden) nodesById.get(nodeId).overridden = true;
    }
  }
}

/**
 * Resolve version clusters for every canonical remote repository group and materialize them.
 *
 * @param {object} ctx - Pass context.
 * @param {Map<string, Array<object>>} remoteGroups - Grouped remote/registry requests.
 * @returns {Promise<void>}
 */
export async function resolveAndMaterializeRemoteGroups(ctx, remoteGroups) {
  for (const [canonRepo, groupReqs] of remoteGroups) {
    const shouldUpgrade =
      ctx.upgradeAll ||
      groupReqs.some((r) => ctx.upgradePackages.has(r.alias) || ctx.upgradePackages.has(r.registryName));
    const clusters = await resolveGroupClusters(ctx, canonRepo, groupReqs, shouldUpgrade);
    if (clusters.length > 0) {
      await materializeClusters(ctx, canonRepo, clusters, shouldUpgrade);
    }
  }
}
