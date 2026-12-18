/**
 * @fileoverview High-level `upkg` package manager commands and graph analysis operations.
 * Re-exports decomposed command groups from `lib/ops/install.mjs`, `lib/ops/graph.mjs`,
 * `lib/ops/audit.mjs`, and `lib/ops/publish.mjs`.
 */

export {
  addDependency,
  checkProject,
  ensureProvider,
  initProject,
  installProject,
  listProject,
  lockProject,
  removeDependency,
  searchRegistry,
  syncProject,
  updateProject,
} from "./ops/install.mjs";
export { outdatedProject, tidyProject, treeProject, whyProject } from "./ops/graph.mjs";
export { auditProject, cacheManage, mirrorExportProject, mirrorVerify } from "./ops/audit.mjs";
export { collectPublishFiles, publishProject } from "./ops/publish.mjs";
