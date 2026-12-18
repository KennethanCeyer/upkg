/**
 * @fileoverview Shared graph-resolution helpers: scoped `[overrides]` matching,
 * feature flag expansion (`[features]` + `dep:opt` activation), lockfile pin lookup,
 * SemVer constraint clustering with yanked-version filtering, and peer verification.
 */

import { splitSpec } from "../manifest.mjs";
import {
  asciiCompare,
  constraintForLevel,
  satisfies,
} from "../semver.mjs";
import { filterCandidates } from "./backtrack.mjs";
import { ResolutionError, formatConflictChain, makeNoVersionsNode } from "./conflict.mjs";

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
 * @param {{kind: string, canonRepo?: string, ref?: string, version?: string, localRelPath?: string}} info - Resolved package metadata.
 * @returns {string} Canonical unique lockfile node ID.
 */
export function buildNodeId(info) {
  if (info.kind === "workspace") return `workspace:${info.localRelPath}`;
  if (info.kind === "local") return `path:${info.localRelPath}`;
  const verToken = info.ref || (info.version ? `v${info.version}` : "HEAD");
  return `${info.canonRepo}@${verToken}`;
}

/**
 * Look up a previously locked version/ref for a `(parentId, alias, canonRepo)` tuple.
 *
 * @param {object} prevLock - Existing lockfile.
 * @param {string} parentId - Parent node ID (`"root"` for root manifest).
 * @param {string} alias - Dependency alias.
 * @param {string} canonRepo - Canonical repository key.
 * @returns {string} Locked ref/version if present and matching `canonRepo`, otherwise `""`.
 */
export function findLockedRef(prevLock, parentId, alias, canonRepo) {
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
 * Expand a package's active `[features]` set transitively, discovering activated optional
 * dependencies (`dep:<alias>` or bare optional alias) and forwarded dependency features (`<dep>/<feat>`).
 *
 * @param {object} manifest - Parsed package manifest.
 * @param {string[]} [requestedFeatures=[]] - Explicit features enabled on this package.
 * @param {boolean} [enableDefault=true] - Whether to include `[features].default` if defined.
 * @returns {{enabled: string[], activatedOptionals: Set<string>, depFeatures: Record<string, string[]>}}
 *   Expanded feature activation state.
 */
export function expandManifestFeatures(manifest, requestedFeatures = [], enableDefault = true) {
  const table = manifest?.features || {};
  const optionalDeps = manifest?.optional || {};
  const queue = [];
  if (enableDefault && Array.isArray(table.default)) {
    queue.push("default");
  }
  for (const f of requestedFeatures || []) {
    if (f) queue.push(f);
  }

  const enabled = new Set();
  const activatedOptionals = new Set();
  const depFeaturesMap = new Map();

  while (queue.length > 0) {
    const feat = queue.shift();
    if (!feat || enabled.has(feat)) continue;

    if (feat.startsWith("dep:")) {
      const optName = feat.slice(4);
      if (optName) activatedOptionals.add(optName);
      continue;
    }
    const slash = feat.indexOf("/");
    if (slash > 0) {
      const depName = feat.slice(0, slash).replace(/\?$/, "");
      const subFeat = feat.slice(slash + 1);
      if (!feat.slice(0, slash).endsWith("?") && Object.prototype.hasOwnProperty.call(optionalDeps, depName)) {
        activatedOptionals.add(depName);
      }
      if (!depFeaturesMap.has(depName)) depFeaturesMap.set(depName, new Set());
      if (subFeat) depFeaturesMap.get(depName).add(subFeat);
      continue;
    }

    enabled.add(feat);
    if (Object.prototype.hasOwnProperty.call(optionalDeps, feat)) {
      activatedOptionals.add(feat);
    }
    const items = table[feat];
    if (Array.isArray(items)) {
      for (const item of items) queue.push(item);
    }
  }

  const depFeatures = {};
  for (const [dep, set] of depFeaturesMap) {
    depFeatures[dep] = [...set].sort(asciiCompare);
  }
  return {
    enabled: [...enabled].sort(asciiCompare),
    activatedOptionals,
    depFeatures,
  };
}

/**
 * Partition SemVer constraints for the same repository into minimal compatible clusters,
 * filtering out yanked versions unless locked or exact-pinned and throwing a PubGrub-formatted
 * `ResolutionError` when a constraint has zero satisfiable versions.
 *
 * @param {Array<{constraint: string, lockedRef: string, pkgName: string, requesterChain: string[]}>} requests - Requests for one repo.
 * @param {string[]} availableTags - Available SemVer tags sorted descending.
 * @param {{
 *   strategy: "highest" | "mvs",
 *   allowPrerelease: boolean,
 *   shouldUpgrade: boolean,
 *   upgradeLevel?: string,
 *   preciseTarget?: string,
 *   yankedSet?: Set<string>
 * }} opts - Selection options.
 * @returns {Array<{selectedTag: string, requests: Array<object>, unifiedCount: number}>}
 *   Resolved clusters assigning each request to a compatible tag.
 */
export function clusterConstraints(requests, availableTags, opts) {
  const clusters = [];
  const yankedSet = opts.yankedSet || new Set();

  const pickBest = (constraints, preferVersion) => {
    const reqObjs = constraints.map((c) => ({ from: "cluster", constraint: c, chain: [] }));
    return filterCandidates(availableTags, yankedSet, reqObjs, {
      strategy: opts.strategy,
      allowPrerelease: opts.allowPrerelease,
      lockedVersion: preferVersion,
    });
  };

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
      const { candidates } = pickBest(combined, prefer);
      if (candidates.length > 0) {
        cl.constraints = combined;
        cl.selectedTag = candidates[0];
        if (!cl.preferRef && req.lockedRef) cl.preferRef = req.lockedRef;
        cl.requests.push(req);
        merged = true;
        break;
      }
    }

    if (!merged) {
      const prefer = !opts.shouldUpgrade ? req.lockedRef : "";
      const { candidates, skippedYanked } = pickBest(reqConstraints, prefer);
      if (candidates.length === 0) {
        const derivation = makeNoVersionsNode({
          pkg: req.pkgName,
          constraint: effectiveConstraint,
          requesterChain: req.requesterChain,
          available: availableTags,
          yanked: skippedYanked,
        });
        throw new ResolutionError(formatConflictChain(derivation, req.requesterChain[0] || "root"), {
          code: "ECONFLICT",
          packageName: req.pkgName,
          requesterChain: req.requesterChain,
          constraint: effectiveConstraint,
          available: availableTags,
          derivation,
        });
      }
      clusters.push({
        constraints: reqConstraints,
        selectedTag: candidates[0],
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
 * Attach a resolved edge from `parentId` to `targetId` under the appropriate dependency group.
 *
 * @param {string} parentId - Owning parent node ID (`"root"` or package node ID).
 * @param {string} scope - Dependency scope (`"prod"`, `"dev"`, `"optional"`, `"peer"`, `"build"`).
 * @param {string} alias - Import alias name.
 * @param {string} targetId - Resolved target lockfile node ID.
 * @param {object} rootEdges - Root edge buckets.
 * @param {Map<string, object>} nodesById - Map of all package nodes.
 * @returns {void}
 */
export function recordEdge(parentId, scope, alias, targetId, rootEdges, nodesById) {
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

/**
 * Verify all recorded peer dependency checks against the resolved root edges.
 *
 * @param {Array<{parentId: string, parentName: string, peerName: string, peerSpec: string}>} peerChecks - Peer checks.
 * @param {object} rootEdges - Resolved root edges.
 * @param {Map<string, object>} nodesById - All resolved package nodes.
 * @param {{strictPeers: boolean, allowPrerelease: boolean}} opts - Peer check options.
 * @param {Array<object>} warnings - Warning accumulator.
 * @returns {void}
 */
export function verifyPeerChecks(peerChecks, rootEdges, nodesById, opts, warnings) {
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
      if (opts.strictPeers) {
        throw new ResolutionError(msg, { code: "EPEERMISSING", packageName: pc.peerName, constraint: expectedConstraint });
      }
      warnings.push({ code: "PEER_MISSING", packageName: pc.peerName, parent: pc.parentId, message: msg });
    } else {
      if (parentNode) parentNode.peerDependencies[pc.peerName] = resolvedPeer.id;
      if (expectedConstraint && expectedConstraint !== "*" && !satisfies(resolvedPeer.version, expectedConstraint, { allowPrerelease: opts.allowPrerelease })) {
        const msg = `Peer dependency '${pc.peerName}@${expectedConstraint}' required by '${pc.parentName}' conflicts with installed '${resolvedPeer.name}@${resolvedPeer.version}'`;
        if (opts.strictPeers) {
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
}
