/**
 * @fileoverview PubGrub-style incompatibility derivation trees, structured `ResolutionError`,
 * and human-friendly causal conflict explanation formatter for `upkg`.
 */

/**
 * Structured error thrown when dependency resolution encounters an unsatisfiable constraint,
 * missing package, strict peer violation, workspace mismatch, or frozen lockfile mismatch.
 */
export class ResolutionError extends Error {
  /**
   * Create a ResolutionError with diagnostic metadata and optional PubGrub derivation tree.
   *
   * @param {string} message - Human-readable conflict description.
   * @param {{
   *   code?: string,
   *   packageName?: string,
   *   requesterChain?: string[],
   *   constraint?: string,
   *   available?: string[],
   *   derivation?: object
   * }} [details={}] - Structured diagnostic context.
   */
  constructor(message, details = {}) {
    super(message);
    this.name = "ResolutionError";
    this.code = details.code || "ERESOLVE";
    this.details = details;
    this.derivation = details.derivation || null;
  }
}

/**
 * Build a leaf incompatibility node representing a single constraint with no matching versions.
 *
 * @param {{
 *   pkg: string,
 *   constraint: string,
 *   requesterChain: string[],
 *   available: string[],
 *   yanked?: string[]
 * }} info - Unsatisfiable leaf details.
 * @returns {{kind: "no_versions", pkg: string, constraint: string, requesterChain: string[], available: string[], yanked: string[]}}
 *   Leaf derivation node.
 */
export function makeNoVersionsNode(info) {
  return {
    kind: "no_versions",
    pkg: info.pkg,
    constraint: info.constraint,
    requesterChain: info.requesterChain || [],
    available: info.available || [],
    yanked: info.yanked || [],
  };
}

/**
 * Build a diamond conflict node when two or more active constraints on the same package
 * have an empty version intersection.
 *
 * @param {{
 *   pkg: string,
 *   constraints: Array<{from: string, constraint: string, chain: string[]}>,
 *   available: string[],
 *   yanked?: string[]
 * }} info - Conflicting requirement details.
 * @returns {{kind: "diamond_conflict", pkg: string, constraints: Array<{from: string, constraint: string, chain: string[]}>, available: string[], yanked: string[]}}
 *   Diamond conflict derivation node.
 */
export function makeDiamondConflictNode(info) {
  return {
    kind: "diamond_conflict",
    pkg: info.pkg,
    constraints: info.constraints || [],
    available: info.available || [],
    yanked: info.yanked || [],
  };
}

/**
 * Build an internal derivation node summarizing why every candidate version of a package
 * failed during backtracking search.
 *
 * @param {{
 *   pkg: string,
 *   constraint: string,
 *   requester: string,
 *   tried: Array<{version: string, cause: object}>
 * }} info - Backtracking failure details.
 * @returns {{kind: "backtrack_exhausted", pkg: string, constraint: string, requester: string, tried: Array<{version: string, cause: object}>}}
 *   Derived incompatibility node.
 */
export function makeBacktrackNode(info) {
  return {
    kind: "backtrack_exhausted",
    pkg: info.pkg,
    constraint: info.constraint,
    requester: info.requester,
    tried: info.tried || [],
  };
}

/**
 * Format a single leaf or internal derivation node into indented causal explanation lines.
 *
 * @param {object} node - Derivation tree node.
 * @param {number} [indent=0] - Current indentation level.
 * @returns {string[]} Indented explanation lines.
 */
function renderNodeLines(node, indent = 0) {
  const pad = "  ".repeat(indent);
  if (!node || typeof node !== "object") return [`${pad}Version solving failed due to an unknown conflict.`];

  if (node.kind === "no_versions") {
    const chain = node.requesterChain?.length ? node.requesterChain.join(" -> ") : "root";
    const avail = node.available?.length ? node.available.join(", ") : "none";
    const lines = [
      `${pad}Because ${chain} requires ${node.pkg} ${node.constraint},`,
      `${pad}  no version of ${node.pkg} satisfies '${node.constraint}' (available: ${avail}).`,
    ];
    if (node.yanked && node.yanked.length > 0) {
      lines.push(`${pad}  note: matching version(s) [${node.yanked.join(", ")}] are yanked and skipped by default.`);
    }
    return lines;
  }

  if (node.kind === "diamond_conflict") {
    const lines = [];
    const reqs = node.constraints || [];
    for (let i = 0; i < reqs.length; i++) {
      const r = reqs[i];
      const prefix = i === 0 ? "Because" : "and because";
      const pathStr = r.chain && r.chain.length > 1 ? ` (via ${r.chain.join(" -> ")})` : "";
      lines.push(`${pad}${prefix} ${r.from} depends on ${node.pkg} ${r.constraint}${pathStr},`);
    }
    const conds = reqs.map((r) => `'${r.constraint}'`).join(" and ");
    const avail = node.available?.length ? node.available.join(", ") : "none";
    lines.push(`${pad}  no version of ${node.pkg} satisfies ${conds} (available: ${avail}).`);
    if (node.yanked && node.yanked.length > 0) {
      lines.push(`${pad}  note: yanked version(s) [${node.yanked.join(", ")}] were excluded.`);
    }
    return lines;
  }

  if (node.kind === "backtrack_exhausted") {
    const lines = [
      `${pad}Because ${node.requester} requires ${node.pkg} ${node.constraint}, every matching version of ${node.pkg} is incompatible:`,
    ];
    const maxShown = 4;
    const shown = node.tried.slice(0, maxShown);
    for (const entry of shown) {
      lines.push(`${pad}  - ${node.pkg}@${entry.version} failed:`);
      lines.push(...renderNodeLines(entry.cause, indent + 2));
    }
    if (node.tried.length > maxShown) {
      lines.push(`${pad}  - ... and ${node.tried.length - maxShown} other version(s) of ${node.pkg} also failed.`);
    }
    return lines;
  }

  return [`${pad}Dependency conflict on ${node.pkg || "unknown package"}.`];
}

/**
 * Format a PubGrub incompatibility derivation tree into a clear, multi-line terminal diagnostic
 * explaining the exact causal chain and offering an actionable resolution hint.
 *
 * @param {object} derivation - Root incompatibility derivation node.
 * @param {string} [rootLabel="root"] - Human-readable root package label (for example `"app@1.0.0"`).
 * @returns {string} Multi-line conflict explanation ready for terminal output.
 */
export function formatConflictChain(derivation, rootLabel = "root") {
  const lines = [
    `Dependency version conflict while resolving ${rootLabel}:`,
    ...renderNodeLines(derivation, 1),
    `Therefore, version solving failed for ${rootLabel}.`,
    `hint: align conflicting constraints in upkg.toml, update an outdated dependency, or pin a resolution in [overrides].`,
  ];
  return lines.join("\n");
}
