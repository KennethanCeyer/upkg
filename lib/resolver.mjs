/**
 * @fileoverview Public barrel entry point for the `upkg` dependency resolution engine.
 * Re-exports the PubGrub backtracking solver, causal incompatibility conflict formatter,
 * feature flag expander, scoped override matcher, workspace linker, and transitive graph resolver.
 */

export {
  ResolutionError,
  formatConflictChain,
  makeBacktrackNode,
  makeDiamondConflictNode,
  makeNoVersionsNode,
} from "./resolver/conflict.mjs";
export { filterCandidates, solveBacktracking } from "./resolver/backtrack.mjs";
export { expandManifestFeatures, matchOverride } from "./resolver/helpers.mjs";
export { linkWorkspaceMembers, resolveGraph } from "./resolver/graph.mjs";
