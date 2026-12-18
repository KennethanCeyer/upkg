/**
 * @fileoverview Security auditing (integrity, advisories, deprecation/yanked status, license policy),
 * content-addressable cache management, and offline mirror export/verify operations for `upkg`.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { ContentStore, verifyIntegrity } from "../integrity.mjs";
import { emptyLockfile, readLockfile } from "../lockfile.mjs";
import { readManifest } from "../manifest.mjs";
import { createTarGzFromDir } from "../provider.mjs";
import { ResolutionError } from "../resolver.mjs";
import { asciiCompare, parseSemVer, satisfies, sortVersionsDesc } from "../semver.mjs";
import { ensureProvider } from "./install.mjs";

/**
 * Resolve the effective SPDX license identifier for a locked package (from lockfile metadata or on-disk `upkg.toml`).
 *
 * @param {object} pkg - Lockfile package record.
 * @returns {string} License identifier, or `""` if unspecified.
 */
function resolvePackageLicense(pkg) {
  if (pkg.license) return String(pkg.license).trim();
  if (pkg.path && fs.existsSync(pkg.path)) {
    const man = readManifest(pkg.path);
    if (man?.package?.license) return man.package.license.trim();
  }
  return "";
}

/**
 * Run all audit checks (integrity, branch pinning, prerelease, deprecation, yanked, license policy,
 * and security advisories) against a single locked package node.
 *
 * @param {object} pkg - Lockfile package record.
 * @param {{opts: object, allowedSet: Set<string> | null, deniedSet: Set<string> | null}} ctx - Audit policy context.
 * @param {Array<{severity: "error" | "warning", code: string, packageId: string, message: string}>} findings - Finding accumulator.
 * @returns {void}
 */
function auditSinglePackage(pkg, ctx, findings) {
  const { opts, allowedSet, deniedSet } = ctx;

  if (pkg.integrity) {
    const chk = verifyIntegrity(pkg.path, pkg.integrity);
    if (!chk.ok) {
      findings.push({ severity: "error", code: "INTEGRITY_MISMATCH", packageId: pkg.id, message: `${pkg.id}: ${chk.reason}` });
    }
  } else if (pkg.path && !fs.existsSync(pkg.path)) {
    findings.push({
      severity: "error",
      code: "MISSING_CHECKOUT",
      packageId: pkg.id,
      message: `${pkg.id}: checkout path missing on disk (${pkg.path})`,
    });
  }

  if (pkg.integritySha512) {
    const chk512 = verifyIntegrity(pkg.path, pkg.integritySha512);
    if (!chk512.ok) {
      findings.push({
        severity: "error",
        code: "INTEGRITY_SHA512_MISMATCH",
        packageId: pkg.id,
        message: `${pkg.id}: SHA-512 ${chk512.reason}`,
      });
    }
  }

  if (pkg.ref === "HEAD" || pkg.ref === "main" || pkg.ref === "master") {
    findings.push({
      severity: "warning",
      code: "UNPINNED_BRANCH",
      packageId: pkg.id,
      message: `${pkg.id}: tracks mutable branch '${pkg.ref}' instead of a SemVer tag`,
    });
  }

  const sv = parseSemVer(pkg.version);
  if (sv && sv.pre.length > 0) {
    findings.push({
      severity: "warning",
      code: "PRERELEASE_VERSION",
      packageId: pkg.id,
      message: `${pkg.id}: uses pre-release version '${pkg.version}'`,
    });
  }

  if (opts.deprecated && opts.deprecated[pkg.name]) {
    findings.push({
      severity: "warning",
      code: "DEPRECATED_PACKAGE",
      packageId: pkg.id,
      message: `${pkg.id}: deprecated — ${opts.deprecated[pkg.name]}`,
    });
  }

  if (opts.yanked && Array.isArray(opts.yanked[pkg.name])) {
    const yList = opts.yanked[pkg.name];
    if (yList.includes(pkg.version) || yList.includes(pkg.ref) || yList.includes(`v${pkg.version}`)) {
      findings.push({
        severity: "error",
        code: "YANKED_VERSION",
        packageId: pkg.id,
        message: `${pkg.id}: installed version '${pkg.version}' has been yanked`,
      });
    }
  }

  if (allowedSet || deniedSet) {
    const lic = resolvePackageLicense(pkg);
    const normLic = lic.toLowerCase();
    if (!lic) {
      findings.push({
        severity: "warning",
        code: "LICENSE_UNKNOWN",
        packageId: pkg.id,
        message: `${pkg.id}: no SPDX license declared in upkg.toml`,
      });
    } else if (deniedSet && deniedSet.has(normLic)) {
      findings.push({
        severity: "error",
        code: "LICENSE_DENIED",
        packageId: pkg.id,
        message: `${pkg.id}: license '${lic}' violates denied license policy`,
      });
    } else if (allowedSet && !allowedSet.has(normLic)) {
      findings.push({
        severity: "error",
        code: "LICENSE_DISALLOWED",
        packageId: pkg.id,
        message: `${pkg.id}: license '${lic}' is not in allowed license list`,
      });
    }
  }

  for (const adv of opts.advisories || []) {
    if (adv.package === pkg.name && satisfies(pkg.version, adv.range, { allowPrerelease: true })) {
      findings.push({
        severity: adv.severity === "low" ? "warning" : "error",
        code: `ADVISORY_${adv.id}`,
        packageId: pkg.id,
        message: `${pkg.id}: ${adv.id} (${adv.severity}) ${adv.summary}`,
      });
    }
  }
}

/**
 * Audit the lockfile and cached packages for integrity tampering (SHA-256 & SHA-512), missing checkouts,
 * duplicate multi-version packages, unpinned branch references, pre-release versions,
 * deprecated/yanked versions, security advisories, and license policy compliance.
 *
 * @param {string} dir - Project root directory.
 * @param {{
 *   advisories?: Array<{package: string, range: string, id: string, severity: string, summary: string}>,
 *   deprecated?: Record<string, string>,
 *   yanked?: Record<string, string[]>,
 *   allowedLicenses?: string[],
 *   deniedLicenses?: string[],
 *   strict?: boolean
 * }} [opts={}] - Audit options.
 * @returns {{
 *   ok: boolean,
 *   checked: number,
 *   findings: Array<{severity: "error" | "warning", code: string, packageId: string, message: string}>,
 *   summary: {errors: number, warnings: number}
 * }} Structured audit report.
 */
export function auditProject(dir, opts = {}) {
  const absDir = path.resolve(dir);
  const lock = readLockfile(absDir);
  if (!lock.exists) {
    throw new ResolutionError("up.lock not found (run 'upkg install' first)", { code: "ENOLOCK" });
  }

  const findings = [];
  const nameCounts = new Map();
  const allowedSet = opts.allowedLicenses?.length
    ? new Set(opts.allowedLicenses.map((l) => l.trim().toLowerCase()))
    : null;
  const deniedSet = opts.deniedLicenses?.length
    ? new Set(opts.deniedLicenses.map((l) => l.trim().toLowerCase()))
    : null;

  for (const pkg of lock.packages) {
    nameCounts.set(pkg.name, (nameCounts.get(pkg.name) || 0) + 1);
    auditSinglePackage(pkg, { opts, allowedSet, deniedSet }, findings);
  }

  for (const [name, count] of nameCounts) {
    if (count > 1) {
      findings.push({
        severity: "warning",
        code: "DUPLICATE_PACKAGE",
        packageId: name,
        message: `Package '${name}' has ${count} coexisting isolated instances in up.lock`,
      });
    }
  }

  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.filter((f) => f.severity === "warning").length;
  const ok = opts.strict ? errors === 0 && warnings === 0 : errors === 0;
  return { ok, checked: lock.packages.length, findings, summary: { errors, warnings } };
}

/**
 * Inspect, verify, prune, quarantine-list, or clean the local `$UP_PKG_DIR` content-addressable store.
 *
 * @param {"dir" | "ls" | "verify" | "prune" | "clean" | "quarantine"} action - Cache management action.
 * @param {{cacheRoot?: string, projectDir?: string, quarantine?: boolean}} [opts={}] - Cache options.
 * @returns {object} Action-specific structured result.
 */
export function cacheManage(action, opts = {}) {
  const provider = ensureProvider(opts);
  const store = new ContentStore(provider.cacheRoot);

  switch (action) {
    case "dir":
      return { cacheRoot: provider.cacheRoot, storeRoot: store.storeRoot, quarantineRoot: store.quarantineRoot };
    case "ls": {
      const entries = store.list();
      const totalBytes = entries.reduce((sum, e) => sum + e.bytes, 0);
      return { cacheRoot: provider.cacheRoot, count: entries.length, totalBytes, entries };
    }
    case "verify":
      return store.verify({ quarantine: Boolean(opts.quarantine) });
    case "quarantine": {
      const items = store.listQuarantined();
      return { quarantineRoot: store.quarantineRoot, count: items.length, items };
    }
    case "prune": {
      const lock = opts.projectDir ? readLockfile(opts.projectDir) : emptyLockfile();
      const keep = new Set(lock.packages.map((p) => p.integrity).filter(Boolean));
      return store.prune(keep);
    }
    case "clean":
      return store.clean();
    default:
      throw new ResolutionError(`Unknown cache action '${action}' (expected dir, ls, verify, quarantine, prune, clean)`, {
        code: "EBADARG",
      });
  }
}

/**
 * Export all locked remote packages from `up.lock` into a self-contained offline sparse registry mirror.
 *
 * @param {string} dir - Project root directory containing `up.lock`.
 * @param {string} outDir - Destination directory for the exported offline mirror.
 * @returns {{outDir: string, packages: number, archives: number}} Export summary.
 */
export function mirrorExportProject(dir, outDir) {
  const absDir = path.resolve(dir);
  const lock = readLockfile(absDir);
  if (!lock.exists) {
    throw new ResolutionError("up.lock not found (run 'upkg install' first)", { code: "ENOLOCK" });
  }
  const absOut = path.resolve(outDir);
  fs.mkdirSync(path.join(absOut, "p"), { recursive: true });
  fs.mkdirSync(path.join(absOut, "dl"), { recursive: true });

  const grouped = new Map();
  for (const pkg of lock.packages) {
    if (pkg.source.startsWith("path:") || pkg.source.startsWith("workspace:")) continue;
    if (!pkg.path || !fs.existsSync(pkg.path)) continue;
    if (!grouped.has(pkg.name)) grouped.set(pkg.name, []);
    grouped.get(pkg.name).push(pkg);
  }

  const indexPackages = [];
  let archives = 0;

  for (const name of [...grouped.keys()].sort(asciiCompare)) {
    const items = grouped.get(name);
    const pkgDlDir = path.join(absOut, "dl", name);
    fs.mkdirSync(pkgDlDir, { recursive: true });
    const repo = items[0].repo || `mirror.local/${name}`;
    const releases = {};
    const versions = [];

    for (const pkg of items) {
      const ver = pkg.version || "0.1.0";
      const tag = pkg.ref && pkg.ref.startsWith("v") ? pkg.ref : `v${ver}`;
      versions.push(tag);
      const gzBuf = createTarGzFromDir(pkg.path, "package/");
      const gzPath = path.join(pkgDlDir, `${ver}.tar.gz`);
      fs.writeFileSync(gzPath, gzBuf);
      const sha256 = crypto.createHash("sha256").update(gzBuf).digest("hex");
      archives++;
      const subMan = readManifest(pkg.path);
      releases[tag] = {
        version: ver,
        tarball: `file://${gzPath}`,
        sha256,
        dependencies: subMan ? subMan.dependencies : {},
      };
    }

    const sortedVers = sortVersionsDesc(versions);
    const latestTag = sortedVers[0] || "";
    const metaDoc = { name, repo, spec: latestTag ? `${repo}@${latestTag}` : repo, versions: sortedVers, releases };
    fs.writeFileSync(path.join(absOut, "p", `${name}.json`), JSON.stringify(metaDoc, null, 2) + "\n", "utf8");
    indexPackages.push({ name, repo, version: latestTag });
  }

  fs.writeFileSync(path.join(absOut, "index.json"), JSON.stringify({ packages: indexPackages }, null, 2) + "\n", "utf8");
  return { outDir: absOut, packages: indexPackages.length, archives };
}

/**
 * Verify an exported offline mirror directory by checking `index.json`, per-package metadata,
 * archive presence, and SHA-256 digests of every `.tar.gz` archive.
 *
 * @param {string} mirrorDir - Path to the offline mirror directory.
 * @returns {{ok: boolean, checked: number, errors: string[]}} Verification summary.
 */
export function mirrorVerify(mirrorDir) {
  const absDir = path.resolve(mirrorDir);
  const idxPath = path.join(absDir, "index.json");
  if (!fs.existsSync(idxPath)) {
    return { ok: false, checked: 0, errors: [`Missing mirror index.json at ${idxPath}`] };
  }
  const idx = JSON.parse(fs.readFileSync(idxPath, "utf8"));
  const errors = [];
  let checked = 0;

  for (const entry of idx.packages || []) {
    const pFile = path.join(absDir, "p", `${entry.name}.json`);
    if (!fs.existsSync(pFile)) {
      errors.push(`Missing metadata ${pFile}`);
      continue;
    }
    const meta = JSON.parse(fs.readFileSync(pFile, "utf8"));
    for (const [tag, rel] of Object.entries(meta.releases || {})) {
      checked++;
      const fp = String(rel.tarball || "").replace(/^file:\/\//, "");
      if (!fp || !fs.existsSync(fp)) {
        errors.push(`Missing archive for ${entry.name}@${tag}: ${fp}`);
        continue;
      }
      const actual = crypto.createHash("sha256").update(fs.readFileSync(fp)).digest("hex");
      const expected = String(rel.sha256 || "").trim().toLowerCase().replace(/^sha256:/, "");
      if (expected && actual !== expected) {
        errors.push(`SHA-256 mismatch for ${entry.name}@${tag} (expected ${expected}, got ${actual})`);
      }
    }
  }
  return { ok: errors.length === 0, checked, errors };
}
