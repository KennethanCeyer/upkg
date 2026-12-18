#!/usr/bin/env node
/**
 * @fileoverview Executable CLI entry point for `upkg` (`up pkg` reference engine).
 * Provides subcommands: `init`, `search`, `add`, `remove`, `list`, `install`, `lock`,
 * `sync`, `update`, `outdated`, `check`, `tree`, `why`, `audit`, `tidy`, `publish`,
 * `mirror`, and `cache`.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  addDependency,
  auditProject,
  cacheManage,
  checkProject,
  initProject,
  installProject,
  listProject,
  lockProject,
  mirrorExportProject,
  mirrorVerify,
  outdatedProject,
  publishProject,
  removeDependency,
  searchRegistry,
  syncProject,
  tidyProject,
  treeProject,
  updateProject,
  whyProject,
} from "../lib/operations.mjs";

const __filename = fileURLToPath(import.meta.url);

/** Current CLI version matching `package.json`. */
export const CLI_VERSION = "0.3.0";

/**
 * Format usage help text for `upkg`.
 *
 * @returns {string} Multiline CLI usage summary.
 */
export function formatHelp() {
  return [
    `upkg ${CLI_VERSION} - GitHub-backed sparse package manager for up`,
    "",
    "Usage:",
    "  upkg <command> [options]",
    "",
    "Commands:",
    "  init [name] [--workspace] [--force]              Create a starter upkg.toml manifest",
    "  search [query] [--json]                          Search indexed packages",
    "  add [--dev|--optional|--peer] <name|spec> [spec] Add a dependency and update up.lock",
    "  remove <name>                                    Remove a dependency from upkg.toml",
    "  list [--json]                                    List direct dependencies",
    "  install [--update|--frozen|--locked|--offline|--prod|--mvs|--single-version|--features <f>]",
    "                                                   Resolve graph and write up.lock (v3)",
    "  lock [--check|--upgrade|--upgrade-package <p>|--dry-run]",
    "                                                   Generate, check, or upgrade up.lock",
    "  sync [--frozen|--locked|--offline|--prod]        Strictly sync and verify integrity",
    "  update [pkg[@ver]...] [--patch|--minor|--major|--latest|--precise <v>|--dry-run|--save]",
    "                                                   Selectively or globally update versions",
    "  outdated [--all] [--json]                        Report Current / Wanted / Latest versions",
    "  check [--no-integrity]                           Offline frozen lockfile & checksum check",
    "  tree [--depth <n>] [--duplicates]                Display the resolved dependency tree",
    "  why <pkg> [--json]                               Explain why a package is installed",
    "  audit [--strict] [--allow-license <l>] [--deny-license <l>] [--json]",
    "                                                   Verify checksums, advisories, and license policy",
    "  publish [--dry-run] [--strict] [--json]          Validate manifest, files, size & build archive",
    "  tidy                                             Drop orphaned lockfile nodes and prune CAS",
    "  mirror <export|verify> <dir>                     Export or verify an air-gapped offline mirror",
    "  cache <dir|ls|verify|quarantine|prune|clean>     Manage the local content-addressable store",
  ].join("\n");
}

/**
 * Parse CLI flag tokens and positional arguments from an argv array.
 *
 * @param {string[]} argv - Argument list after the subcommand name.
 * @returns {{flags: Record<string, string | boolean | string[]>, positionals: string[]}} Parsed flags and positionals.
 */
export function parseCliArgs(argv) {
  const flags = {};
  const positionals = [];
  const valueFlags = new Set([
    "--depth",
    "--precise",
    "--upgrade-package",
    "--cwd",
    "--cache-dir",
    "--registry",
    "--features",
    "--allow-license",
    "--deny-license",
  ]);

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (valueFlags.has(tok) && i + 1 < argv.length) {
      const key = tok.slice(2);
      const val = argv[++i];
      if (key === "upgrade-package") {
        if (!Array.isArray(flags[key])) flags[key] = [];
        flags[key].push(val);
      } else {
        flags[key] = val;
      }
      continue;
    }
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      if (eq > 0) flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      else flags[tok.slice(2)] = true;
      continue;
    }
    if (tok === "-u") flags.update = true;
    else if (tok === "-h") flags.help = true;
    else if (tok === "-v") flags.version = true;
    else positionals.push(tok);
  }

  return { flags, positionals };
}

/**
 * Format a Lockfile diff into concise human-readable lines.
 *
 * @param {ReturnType<import("../lib/lockfile.mjs").diffLockfiles>} diff - Structured lockfile diff.
 * @returns {string[]} Formatted summary lines.
 */
function formatDiffLines(diff) {
  const lines = [];
  for (const a of diff.added) lines.push(`  + ${a.name}@${a.version}`);
  for (const u of diff.upgraded) lines.push(`  ^ ${u.name} ${u.from} -> ${u.to}`);
  for (const d of diff.downgraded) lines.push(`  v ${d.name} ${d.from} -> ${d.to}`);
  for (const c of diff.changed) lines.push(`  ~ ${c.name} (${c.reason})`);
  for (const r of diff.removed) lines.push(`  - ${r.name}@${r.version}`);
  return lines;
}

/**
 * Split a comma-separated CLI flag string into trimmed non-empty entries.
 *
 * @param {string | boolean | string[] | undefined} raw - Raw flag value.
 * @returns {string[]} Parsed list of tokens.
 */
function parseCsvFlag(raw) {
  if (typeof raw !== "string") return [];
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

/**
 * Handle project manifest and search subcommands (`init`, `search`, `add`, `remove`, `list`).
 *
 * @param {string} cmd - Subcommand name.
 * @param {object} ctx - Parsed CLI execution context.
 * @returns {Promise<number | null>} Exit code if handled, or `null` if not matched.
 */
async function handleManifestCommands(cmd, ctx) {
  const { dir, flags, positionals, sharedOpts, out, errOut } = ctx;
  if (cmd === "init") {
    const res = initProject(dir, { name: positionals[0], workspace: Boolean(flags.workspace), force: Boolean(flags.force) });
    out(res.created ? `Created ${res.path}` : `upkg.toml already exists at ${res.path}`);
    return 0;
  }
  if (cmd === "search") {
    const results = await searchRegistry(positionals.join(" "), sharedOpts);
    if (flags.json) out(JSON.stringify(results, null, 2));
    else if (results.length === 0) out("No matching packages found.");
    else for (const p of results) out(`${p.name}@${p.version} [${p.category}] - ${p.description || p.repo}`);
    return 0;
  }
  if (cmd === "add") {
    if (positionals.length === 0) {
      errOut("usage: upkg add [--dev|--optional|--peer] <name|spec> [spec]");
      return 1;
    }
    const res = await addDependency(dir, positionals[0], {
      ...sharedOpts,
      spec: positionals[1],
      dev: Boolean(flags.dev),
      optional: Boolean(flags.optional),
      peer: Boolean(flags.peer),
      build: Boolean(flags.build),
      install: !flags["no-install"],
    });
    out(`Added ${res.name} = "${res.spec}" to [${res.section}]`);
    return 0;
  }
  if (cmd === "remove" || cmd === "rm") {
    if (positionals.length === 0) {
      errOut("usage: upkg remove <name>");
      return 1;
    }
    const res = await removeDependency(dir, positionals[0], { ...sharedOpts, install: !flags["no-install"] });
    if (!res.removed) {
      errOut(`Dependency '${positionals[0]}' not found in upkg.toml`);
      return 1;
    }
    out(`Removed '${positionals[0]}' from ${res.sections.join(", ")}`);
    return 0;
  }
  if (cmd === "list") {
    const res = listProject(dir);
    if (flags.json) out(JSON.stringify(res, null, 2));
    else {
      out(`${res.package.name || "root"}@${res.package.version}`);
      for (const sec of ["dependencies", "dev", "optional", "peer", "build"]) {
        const entries = Object.entries(res[sec]);
        if (entries.length === 0) continue;
        out(`[${sec}]`);
        for (const [k, v] of entries) out(`  ${k} = "${v}"`);
      }
    }
    return 0;
  }
  return null;
}

/**
 * Handle resolution and lockfile subcommands (`install`, `lock`, `sync`, `update`, `check`).
 *
 * @param {string} cmd - Subcommand name.
 * @param {object} ctx - Parsed CLI execution context.
 * @returns {Promise<number | null>} Exit code if handled, or `null` if not matched.
 */
async function handleInstallCommands(cmd, ctx) {
  const { dir, flags, positionals, sharedOpts, out } = ctx;
  if (cmd === "install") {
    const res = await installProject(dir, {
      ...sharedOpts,
      update: Boolean(flags.update),
      frozen: Boolean(flags.frozen || flags.locked),
      offline: Boolean(flags.offline),
      prod: Boolean(flags.prod || flags["no-dev"]),
      strategy: flags.mvs ? "mvs" : undefined,
      strictPeers: Boolean(flags["strict-peers"]),
      allowPrerelease: Boolean(flags.prerelease),
      singleVersion: Boolean(flags["single-version"]),
      features: parseCsvFlag(flags.features),
      dryRun: Boolean(flags["dry-run"]),
    });
    if (flags.json) {
      out(JSON.stringify({ profile: res.profile, diff: res.diff, warnings: res.warnings }, null, 2));
    } else {
      out(`Resolved ${res.lock.packages.length} package(s) into up.lock (v${res.lock.version})`);
      for (const line of formatDiffLines(res.diff)) out(line);
      for (const w of res.warnings) out(`warning [${w.code}]: ${w.message}`);
      if (flags.profile) {
        const p = res.profile;
        out(
          `profile: resolve_ms=${p.resolveMs} edges=${p.graphEdges} unique=${p.uniquePackages} ` +
            `dedupe=${p.dedupeHits} unified=${p.semverUnifications} clones=${p.clones} remote=${p.remoteQueries}`
        );
      }
    }
    return 0;
  }
  if (cmd === "lock") {
    const res = await lockProject(dir, {
      ...sharedOpts,
      check: Boolean(flags.check),
      upgrade: Boolean(flags.upgrade),
      upgradePackage: flags["upgrade-package"],
      dryRun: Boolean(flags["dry-run"]),
      offline: Boolean(flags.offline),
      strategy: flags.mvs ? "mvs" : undefined,
    });
    out(
      flags.check
        ? `up.lock is up to date (${res.lock.packages.length} package(s))`
        : `Locked ${res.lock.packages.length} package(s)${flags["dry-run"] ? " (dry-run)" : ""}`
    );
    for (const line of formatDiffLines(res.diff)) out(line);
    return 0;
  }
  if (cmd === "sync") {
    const res = await syncProject(dir, {
      ...sharedOpts,
      frozen: Boolean(flags.frozen || flags.locked),
      offline: Boolean(flags.offline),
      prod: Boolean(flags.prod || flags["no-dev"]),
    });
    out(`Synced ${res.lock.packages.length} package(s)`);
    return 0;
  }
  if (cmd === "update" || cmd === "upgrade") {
    const level = flags.major ? "major" : flags.latest ? "latest" : flags.patch ? "patch" : "minor";
    const res = await updateProject(dir, {
      ...sharedOpts,
      packages: positionals,
      level,
      precise: typeof flags.precise === "string" ? flags.precise : undefined,
      dryRun: Boolean(flags["dry-run"]),
      save: Boolean(flags.save),
      strategy: flags.mvs ? "mvs" : undefined,
    });
    if (flags.json) out(JSON.stringify({ diff: res.diff, savedManifest: res.savedManifest, dryRun: res.dryRun }, null, 2));
    else if (!res.diff.hasChanges) out("All targeted dependencies are already up to date.");
    else {
      out(res.dryRun ? "Planned updates (dry-run):" : "Updated dependencies:");
      for (const line of formatDiffLines(res.diff)) out(line);
    }
    return 0;
  }
  if (cmd === "check") {
    const res = await checkProject(dir, { ...sharedOpts, verifyIntegrity: !flags["no-integrity"] });
    out(`up.lock verified offline (${res.lock.packages.length} package(s), SHA-256 integrity ok)`);
    return 0;
  }
  return null;
}

/**
 * Handle graph inspection, security audit, publishing, mirror, and cache subcommands.
 *
 * @param {string} cmd - Subcommand name.
 * @param {object} ctx - Parsed CLI execution context.
 * @returns {Promise<number | null>} Exit code if handled, or `null` if not matched.
 */
async function handleInspectAndOpsCommands(cmd, ctx) {
  const { dir, flags, positionals, sharedOpts, out, errOut } = ctx;
  if (cmd === "outdated") {
    const rows = await outdatedProject(dir, { ...sharedOpts, all: Boolean(flags.all) });
    if (flags.json) out(JSON.stringify(rows, null, 2));
    else if (rows.length === 0) out("No remote packages to inspect.");
    else {
      out("Package | Section | Current | Wanted | Latest | Status");
      for (const r of rows) out(`${r.name} | ${r.section} | ${r.current} | ${r.wanted} | ${r.latest} | ${r.upgradeKind}`);
    }
    return 0;
  }
  if (cmd === "tree" || cmd === "ls") {
    const depth = typeof flags.depth === "string" ? Number(flags.depth) : undefined;
    const res = treeProject(dir, { depth, duplicatesOnly: Boolean(flags.duplicates) });
    out(flags.json ? JSON.stringify(res, null, 2) : res.text);
    return 0;
  }
  if (cmd === "why" || cmd === "explain") {
    if (positionals.length === 0) {
      errOut("usage: upkg why <package>");
      return 1;
    }
    const res = whyProject(dir, positionals[0]);
    out(flags.json ? JSON.stringify(res, null, 2) : res.text);
    return res.matches.length > 0 ? 0 : 1;
  }
  if (cmd === "audit") {
    const res = auditProject(dir, {
      strict: Boolean(flags.strict),
      allowedLicenses: parseCsvFlag(flags["allow-license"]),
      deniedLicenses: parseCsvFlag(flags["deny-license"]),
    });
    if (flags.json) out(JSON.stringify(res, null, 2));
    else {
      out(`Audited ${res.checked} package(s): ${res.summary.errors} error(s), ${res.summary.warnings} warning(s)`);
      for (const f of res.findings) out(`  [${f.severity.toUpperCase()}] ${f.code}: ${f.message}`);
    }
    return res.ok ? 0 : 1;
  }
  if (cmd === "publish") {
    const res = publishProject(dir, { dryRun: flags["dry-run"] !== false, strict: Boolean(flags.strict) });
    if (flags.json) out(JSON.stringify(res, null, 2));
    else {
      out(`Publish ${res.dryRun ? "(dry-run) " : ""}${res.package.name}@${res.package.version}: ${res.fileCount} file(s), ${res.totalBytes} B raw, ${res.tarballBytes} B .tar.gz`);
      for (const w of res.warnings) out(`  [WARN] ${w.code}: ${w.message}`);
      for (const e of res.errors) out(`  [ERROR] ${e.code}: ${e.message}`);
    }
    return res.ok ? 0 : 1;
  }
  if (cmd === "tidy") {
    const res = await tidyProject(dir, sharedOpts);
    out(`Tidied up.lock: removed ${res.removedNodes} orphaned node(s), pruned ${res.prunedObjects} cache object(s) (${res.freedBytes} bytes)`);
    return 0;
  }
  if (cmd === "mirror") {
    const [action, targetDir] = positionals;
    if (!action || !targetDir || (action !== "export" && action !== "verify")) {
      errOut("usage: upkg mirror <export|verify> <dir>");
      return 1;
    }
    if (action === "export") {
      const res = mirrorExportProject(dir, targetDir);
      out(flags.json ? JSON.stringify(res, null, 2) : `Exported offline mirror to ${res.outDir} (${res.packages} package(s), ${res.archives} archive(s))`);
      return 0;
    }
    const res = mirrorVerify(targetDir);
    out(flags.json ? JSON.stringify(res, null, 2) : `Verified mirror: ${res.checked} archive(s), ${res.errors.length} error(s)`);
    return res.ok ? 0 : 1;
  }
  if (cmd === "cache") {
    const action = positionals[0] || "dir";
    const res = cacheManage(action, { cacheRoot: sharedOpts.cacheRoot, projectDir: dir, quarantine: Boolean(flags.quarantine) });
    out(JSON.stringify(res, null, 2));
    return 0;
  }
  return null;
}

/**
 * Execute a complete `upkg` CLI invocation and write output via injectable writers.
 *
 * @param {string[]} argv - Command arguments excluding `node` and script path.
 * @param {{cwd?: string, stdout?: (line: string) => void, stderr?: (line: string) => void, provider?: object, memoryPackages?: object}} [io={}] - Context.
 * @returns {Promise<number>} Process exit code (`0` on success, non-zero on failure).
 */
export async function runCli(argv, io = {}) {
  const out = io.stdout || ((msg) => console.log(msg));
  const errOut = io.stderr || ((msg) => console.error(msg));

  if (!argv || argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    out(formatHelp());
    return 0;
  }
  if (argv[0] === "--version" || argv[0] === "-v" || argv[0] === "version") {
    out(`upkg ${CLI_VERSION}`);
    return 0;
  }

  const cmd = argv[0];
  const { flags, positionals } = parseCliArgs(argv.slice(1));
  const dir = path.resolve(String(flags.cwd || io.cwd || process.cwd()));
  const sharedOpts = {
    provider: io.provider,
    memoryPackages: io.memoryPackages,
    cacheRoot: typeof flags["cache-dir"] === "string" ? flags["cache-dir"] : undefined,
    registryUrl: typeof flags.registry === "string" ? flags.registry : undefined,
  };
  const ctx = { dir, flags, positionals, sharedOpts, out, errOut };

  try {
    const code =
      (await handleManifestCommands(cmd, ctx)) ??
      (await handleInstallCommands(cmd, ctx)) ??
      (await handleInspectAndOpsCommands(cmd, ctx));
    if (code !== null) return code;
    errOut(`Unknown command: ${cmd}`);
    return 1;
  } catch (err) {
    errOut(`error${err.code ? ` [${err.code}]` : ""}: ${err.message}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
