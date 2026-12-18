/**
 * @fileoverview PubGrub-inspired backtracking SemVer dependency solver with unit propagation,
 * minimum-remaining-values (MRV) variable selection, yanked-version filtering, cycle safety,
 * feature flag propagation, and causal incompatibility derivation tree generation.
 */

import { asciiCompare, compareSemVer, isSemVerRange, parseSemVer, satisfies, sortVersionsDesc } from "../semver.mjs";
import {
  ResolutionError,
  formatConflictChain,
  makeBacktrackNode,
  makeDiamondConflictNode,
  makeNoVersionsNode,
} from "./conflict.mjs";

/**
 * Determine whether a constraint explicitly pins an exact version (allowing a yanked version
 * when explicitly locked or pinned via `=1.2.3` or `1.2.3`).
 *
 * @param {string} constraint - Raw SemVer constraint.
 * @param {string} ver - Candidate version string.
 * @returns {boolean} `true` if `constraint` is an exact pin matching `ver`.
 */
function isExactPinFor(constraint, ver) {
  const c = String(constraint || "").trim();
  if (!c) return false;
  const raw = c.startsWith("=") && !c.startsWith("=>") ? c.slice(1).trim() : c;
  if (isSemVerRange(raw)) return false;
  const svC = parseSemVer(raw);
  const svV = parseSemVer(ver);
  return Boolean(svC && svV && compareSemVer(svC, svV) === 0);
}

/**
 * Filter available versions of a package against a set of active constraints, skipping yanked
 * versions unless locked or exact-pinned, and ordering by Highest-Compatible or MVS + lockfile preference.
 *
 * @param {string[]} allVersions - All available versions of the package.
 * @param {Set<string>} yankedSet - Set of yanked version tags.
 * @param {Array<{from: string, constraint: string, chain: string[]}>} reqs - Active constraints on this package.
 * @param {{strategy: "highest" | "mvs", allowPrerelease: boolean, lockedVersion?: string}} opts - Ordering options.
 * @returns {{candidates: string[], skippedYanked: string[]}} Ordered candidate versions and excluded yanked tags.
 */
export function filterCandidates(allVersions, yankedSet, reqs, opts) {
  const sortedDesc = sortVersionsDesc(allVersions);
  const allowPre = Boolean(opts.allowPrerelease);
  const matchingAll = sortedDesc.filter((v) => reqs.every((r) => satisfies(v, r.constraint, { allowPrerelease: allowPre })));

  const skippedYanked = [];
  const candidates = [];
  for (const v of matchingAll) {
    const isYanked = yankedSet && (yankedSet.has(v) || yankedSet.has(v.replace(/^v/, "")));
    if (isYanked) {
      const lockedMatch =
        opts.lockedVersion &&
        parseSemVer(opts.lockedVersion) &&
        parseSemVer(v) &&
        compareSemVer(parseSemVer(opts.lockedVersion), parseSemVer(v)) === 0;
      const exactPinned = reqs.some((r) => isExactPinFor(r.constraint, v));
      if (!lockedMatch && !exactPinned) {
        skippedYanked.push(v);
        continue;
      }
    }
    candidates.push(v);
  }

  if (opts.strategy === "mvs") {
    candidates.reverse();
  }

  if (opts.lockedVersion) {
    const lockSv = parseSemVer(opts.lockedVersion);
    if (lockSv) {
      const idx = candidates.findIndex((c) => {
        const sv = parseSemVer(c);
        return sv && compareSemVer(sv, lockSv) === 0;
      });
      if (idx > 0) {
        const [hit] = candidates.splice(idx, 1);
        candidates.unshift(hit);
      }
    }
  }

  return { candidates, skippedYanked };
}

/**
 * Compute all currently active constraints and enabled features induced by the root manifest
 * and every currently assigned `(pkg -> version)` pair.
 *
 * @param {{rootName: string, rootVersion: string, rootDeps: Array<{name: string, constraint: string, optional?: boolean, features?: string[]}>}} rootSpec - Root requirements.
 * @param {Map<string, string>} assigned - Partial assignment map.
 * @param {Map<string, Map<string, Array<{name: string, constraint: string, optional?: boolean, features?: string[]}>>>} depCache - Cached per-version dependencies.
 * @returns {{constraintsByPkg: Map<string, Array<{from: string, constraint: string, chain: string[], optional: boolean}>>, featuresByPkg: Map<string, Set<string>>}}
 *   Active constraints and requested feature sets.
 */
function collectActiveConstraints(rootSpec, assigned, depCache) {
  const constraintsByPkg = new Map();
  const featuresByPkg = new Map();
  const rootLabel = `${rootSpec.rootName}@${rootSpec.rootVersion}`;

  const addReq = (dep, fromLabel, chain) => {
    if (!constraintsByPkg.has(dep.name)) constraintsByPkg.set(dep.name, []);
    constraintsByPkg.get(dep.name).push({
      from: fromLabel,
      constraint: dep.constraint || "*",
      chain: [...chain, dep.name],
      optional: Boolean(dep.optional),
    });
    if (Array.isArray(dep.features) && dep.features.length > 0) {
      if (!featuresByPkg.has(dep.name)) featuresByPkg.set(dep.name, new Set());
      for (const f of dep.features) featuresByPkg.get(dep.name).add(f);
    }
  };

  const queue = [{ pkg: null, fromLabel: rootLabel, chain: [rootLabel], deps: rootSpec.rootDeps || [] }];
  const expanded = new Set();

  while (queue.length > 0) {
    const cur = queue.shift();
    for (const dep of cur.deps) {
      addReq(dep, cur.fromLabel, cur.chain);
      if (assigned.has(dep.name) && !expanded.has(dep.name)) {
        expanded.add(dep.name);
        const ver = assigned.get(dep.name);
        const pkgDeps = depCache.get(dep.name)?.get(ver) || [];
        queue.push({
          pkg: dep.name,
          fromLabel: `${dep.name}@${ver}`,
          chain: [...cur.chain, `${dep.name}@${ver}`],
          deps: pkgDeps,
        });
      }
    }
  }

  return { constraintsByPkg, featuresByPkg };
}

/**
 * Pick the next unassigned package using MRV (minimum remaining candidate count) so unit
 * propagation runs immediately and conflicts surface at minimal search depth.
 *
 * @param {Map<string, Array<object>>} constraintsByPkg - Active constraints per package.
 * @param {Map<string, string>} assigned - Currently assigned versions.
 * @param {Map<string, {versions: string[], yanked: Set<string>}>} pkgMetaCache - Cached package metadata.
 * @param {{strategy: "highest" | "mvs", allowPrerelease: boolean, lockedVersions: Map<string, string>}} opts - Solver options.
 * @returns {{
 *   status: "solved" | "conflict" | "branch",
 *   pkg?: string,
 *   candidates?: string[],
 *   reqs?: Array<object>,
 *   cause?: object
 * }} Next search decision.
 */
function selectNextDecision(constraintsByPkg, assigned, pkgMetaCache, opts) {
  // First verify every already-assigned package still satisfies all newly added constraints (handles cycles & diamonds).
  for (const [pkg, reqs] of constraintsByPkg) {
    const meta = pkgMetaCache.get(pkg) || { versions: [], yanked: new Set() };
    const requiredReqs = reqs.filter((r) => !r.optional);
    if (requiredReqs.length === 0) continue;

    if (assigned.has(pkg)) {
      const chosen = assigned.get(pkg);
      const failing = requiredReqs.find((r) => !satisfies(chosen, r.constraint, { allowPrerelease: opts.allowPrerelease }));
      if (failing) {
        const conflictReqs = requiredReqs.map((r) => ({ from: r.from, constraint: r.constraint, chain: r.chain }));
        return {
          status: "conflict",
          cause: makeDiamondConflictNode({
            pkg,
            constraints: conflictReqs,
            available: meta.versions,
            yanked: [...meta.yanked],
          }),
        };
      }
    }
  }

  let best = null;
  for (const pkg of [...constraintsByPkg.keys()].sort(asciiCompare)) {
    if (assigned.has(pkg)) continue;
    const reqs = constraintsByPkg.get(pkg);
    const requiredReqs = reqs.filter((r) => !r.optional);
    if (requiredReqs.length === 0) continue;

    const meta = pkgMetaCache.get(pkg) || { versions: [], yanked: new Set() };
    const { candidates, skippedYanked } = filterCandidates(meta.versions, meta.yanked, requiredReqs, {
      strategy: opts.strategy,
      allowPrerelease: opts.allowPrerelease,
      lockedVersion: opts.lockedVersions.get(pkg),
    });

    if (candidates.length === 0) {
      const cause =
        requiredReqs.length > 1
          ? makeDiamondConflictNode({
              pkg,
              constraints: requiredReqs.map((r) => ({ from: r.from, constraint: r.constraint, chain: r.chain })),
              available: meta.versions,
              yanked: skippedYanked,
            })
          : makeNoVersionsNode({
              pkg,
              constraint: requiredReqs[0].constraint,
              requesterChain: requiredReqs[0].chain,
              available: meta.versions,
              yanked: skippedYanked,
            });
      return { status: "conflict", cause };
    }

    if (!best || candidates.length < best.candidates.length) {
      best = { pkg, candidates, reqs: requiredReqs };
      if (candidates.length === 1) break; // Unit propagation priority
    }
  }

  if (!best) return { status: "solved" };
  return { status: "branch", ...best };
}

/**
 * Solve a full package version assignment via PubGrub-style backtracking search.
 * Throws a `ResolutionError` containing a structured causal derivation tree when unsatisfiable.
 *
 * @param {{
 *   rootName: string,
 *   rootVersion?: string,
 *   rootDeps: Array<{name: string, constraint: string, optional?: boolean, features?: string[]}>
 * }} rootSpec - Root package dependency constraints.
 * @param {(pkgName: string) => Promise<{
 *   versions: string[],
 *   yanked?: Set<string> | string[],
 *   getDeps: (version: string, activeFeatures?: Set<string>) => Promise<Array<{name: string, constraint: string, optional?: boolean, features?: string[]}>>
 * } | null>} fetchPkgInfo - Async provider returning versions, yanked set, and per-version dependencies.
 * @param {{
 *   strategy?: "highest" | "mvs",
 *   allowPrerelease?: boolean,
 *   lockedVersions?: Map<string, string> | Record<string, string>,
 *   maxSteps?: number
 * }} [opts={}] - Solver configuration.
 * @returns {Promise<{solution: Map<string, string>, features: Map<string, Set<string>>, backtracks: number, steps: number}>}
 *   Consistent version assignment and search telemetry.
 */
export async function solveBacktracking(rootSpec, fetchPkgInfo, opts = {}) {
  const strategy = opts.strategy === "mvs" ? "mvs" : "highest";
  const allowPrerelease = Boolean(opts.allowPrerelease);
  const maxSteps = opts.maxSteps ?? 4000;
  const lockedVersions =
    opts.lockedVersions instanceof Map
      ? opts.lockedVersions
      : new Map(Object.entries(opts.lockedVersions || {}));

  const pkgMetaCache = new Map();
  const depCache = new Map();
  const rootLabel = `${rootSpec.rootName || "root"}@${rootSpec.rootVersion || "0.1.0"}`;

  const ensurePkgMeta = async (name) => {
    if (pkgMetaCache.has(name)) return pkgMetaCache.get(name);
    const info = await fetchPkgInfo(name);
    const entry = info
      ? {
          versions: sortVersionsDesc(info.versions || []),
          yanked: info.yanked instanceof Set ? info.yanked : new Set(info.yanked || []),
          getDeps: info.getDeps,
        }
      : { versions: [], yanked: new Set(), getDeps: async () => [] };
    pkgMetaCache.set(name, entry);
    return entry;
  };

  const ensureDeps = async (name, ver, activeFeatures) => {
    if (!depCache.has(name)) depCache.set(name, new Map());
    const byVer = depCache.get(name);
    if (byVer.has(ver)) return byVer.get(ver);
    const meta = await ensurePkgMeta(name);
    const deps = await meta.getDeps(ver, activeFeatures);
    byVer.set(ver, deps || []);
    return byVer.get(ver);
  };

  let steps = 0;
  let backtracks = 0;
  const assigned = new Map();

  const search = async () => {
    if (++steps > maxSteps) {
      throw new ResolutionError(`Version solver exceeded ${maxSteps} backtracking steps for ${rootLabel}`, {
        code: "ECONFLICT",
      });
    }

    const { constraintsByPkg, featuresByPkg } = collectActiveConstraints(rootSpec, assigned, depCache);
    for (const pkg of constraintsByPkg.keys()) {
      await ensurePkgMeta(pkg);
    }

    const decision = selectNextDecision(constraintsByPkg, assigned, pkgMetaCache, {
      strategy,
      allowPrerelease,
      lockedVersions,
    });

    if (decision.status === "solved") {
      return { ok: true, features: featuresByPkg };
    }
    if (decision.status === "conflict") {
      return { ok: false, cause: decision.cause };
    }

    const tried = [];
    for (const ver of decision.candidates) {
      await ensureDeps(decision.pkg, ver, featuresByPkg.get(decision.pkg));
      assigned.set(decision.pkg, ver);
      const sub = await search();
      if (sub.ok) return sub;
      assigned.delete(decision.pkg);
      backtracks++;
      tried.push({ version: ver, cause: sub.cause });
    }

    if (tried.length === 1) {
      return { ok: false, cause: tried[0].cause };
    }

    const primaryReq = decision.reqs[0];
    return {
      ok: false,
      cause: makeBacktrackNode({
        pkg: decision.pkg,
        constraint: decision.reqs.map((r) => r.constraint).join(" & "),
        requester: primaryReq.from,
        tried,
      }),
    };
  };

  const outcome = await search();
  if (!outcome.ok) {
    const message = formatConflictChain(outcome.cause, rootLabel);
    throw new ResolutionError(message, {
      code: "ECONFLICT",
      derivation: outcome.cause,
    });
  }

  return {
    solution: new Map(assigned),
    features: outcome.features,
    backtracks,
    steps,
  };
}
