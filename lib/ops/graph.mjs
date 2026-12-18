/**
 * @fileoverview Dependency graph inspection and maintenance operations for `upkg`:
 * `outdated`, `tree`, `why`, and `tidy`.
 */

import path from "node:path";

import { readLockfile } from "../lockfile.mjs";
import { isRemoteSpec, readManifest, splitSpec } from "../manifest.mjs";
import { ResolutionError } from "../resolver.mjs";
import { asciiCompare, classifyUpgrade, parseSemVer, selectVersion } from "../semver.mjs";
import { ensureProvider, installProject } from "./install.mjs";

/**
 * Inspect direct (and optionally transitive) dependencies to report Current, Wanted, and Latest versions.
 *
 * @param {string} dir - Project root directory.
 * @param {{all?: boolean, provider?: import("../provider.mjs").PackageProvider, cacheRoot?: string, registryUrl?: string, memoryPackages?: object}} [opts={}] - Outdated options.
 * @returns {Promise<Array<{name: string, source: string, section: string, current: string, wanted: string, latest: string, upgradeKind: string, outdated: boolean}>>}
 *   Sorted list of dependency version status rows.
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
   * @param {string} tag - Optional scope badge.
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

  const rootChildren = [
    ...Object.keys(lock.root.workspaceMembers || {}).sort(asciiCompare).map((k) => ({ alias: k, id: lock.root.workspaceMembers[k], tag: "workspace" })),
    ...Object.keys(lock.root.dependencies || {}).sort(asciiCompare).map((k) => ({ alias: k, id: lock.root.dependencies[k], tag: "" })),
    ...Object.keys(lock.root.devDependencies || {}).sort(asciiCompare).map((k) => ({ alias: k, id: lock.root.devDependencies[k], tag: "dev" })),
    ...Object.keys(lock.root.optionalDependencies || {}).sort(asciiCompare).map((k) => ({ alias: k, id: lock.root.optionalDependencies[k], tag: "optional" })),
  ];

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
  lines.push("", `${lock.packages.length} unique package(s), ${multiCount} multi-version group(s)`);

  return { text: lines.join("\n"), uniquePackages: lock.packages.length, multiVersionGroups: multiCount, duplicates };
}

/**
 * Trace every dependency path from the root manifest to all installed instances of `targetName`.
 *
 * @param {string} dir - Project root directory.
 * @param {string} targetName - Package name or full node ID to explain.
 * @returns {{target: string, matches: Array<{id: string, name: string, version: string, source: string, paths: string[][]}>, text: string}}
 *   Inverted dependency trace report.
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
   * @param {Set<string>} visited - Active recursion stack for cycle safety.
   * @returns {void}
   */
  function dfs(currentId, trail, visited) {
    const node = lock.byId[currentId];
    if (!node) return;
    const nextTrail = [...trail, `${node.name}@${node.version || node.ref}`];
    if (targetIds.has(currentId)) pathsByTarget.get(currentId).push(nextTrail);
    if (visited.has(currentId)) return;
    visited.add(currentId);
    const edges = { ...node.dependencies, ...node.optionalDependencies };
    for (const k of Object.keys(edges).sort(asciiCompare)) dfs(edges[k], nextTrail, visited);
    visited.delete(currentId);
  }

  const rootEdges = [
    ...Object.entries(lock.root.workspaceMembers || {}),
    ...Object.entries(lock.root.dependencies || {}),
    ...Object.entries(lock.root.devDependencies || {}),
    ...Object.entries(lock.root.optionalDependencies || {}),
  ].sort((a, b) => asciiCompare(a[0], b[0]));

  for (const [, id] of rootEdges) dfs(id, [rootLabel], new Set());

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
      for (const p of m.paths) lines.push(`  ${p.join(" -> ")}`);
    }
  }

  return { target: query, matches, text: lines.join("\n") };
}

/**
 * Tidy a project by re-resolving to drop orphaned lockfile entries and pruning unreferenced
 * objects from the content-addressable store.
 *
 * @param {string} dir - Project root directory.
 * @param {{provider?: import("../provider.mjs").PackageProvider, cacheRoot?: string, registryUrl?: string, memoryPackages?: object}} [opts={}] - Tidy options.
 * @returns {Promise<{removedNodes: number, prunedObjects: number, freedBytes: number, lock: ReturnType<typeof readLockfile>}>}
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
