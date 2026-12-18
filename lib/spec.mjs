/**
 * @fileoverview Dependency specifier parsing and canonicalization helpers for `upkg`.
 * Classifies remote Git URLs, local filesystem paths, and workspace protocols, splits
 * `<base>@<ref>` specifiers, infers default package aliases, and normalizes equivalent
 * GitHub/Git URLs to a single canonical repository key.
 */

/**
 * Determine whether a raw dependency specification refers to a remote Git repository.
 *
 * @param {string} spec - Dependency specifier string.
 * @returns {boolean} `true` if `spec` is a remote or `file://` Git URL/host specifier.
 */
export function isRemoteSpec(spec) {
  const s = String(spec ?? "").trim();
  if (!s) return false;
  if (/^(https?:\/\/|ssh:\/\/|git@|file:\/\/)/i.test(s)) return true;
  if (/^[A-Za-z0-9.-]+\.[A-Za-z]{2,}\/[^/\s]+\/[^/\s]+/.test(s)) return true;
  return false;
}

/**
 * Determine whether a dependency specification uses the workspace protocol (`workspace:*`, `workspace:^`, `workspace:~`).
 *
 * @param {string} spec - Dependency specifier string.
 * @returns {boolean} `true` if `spec` starts with `workspace:`.
 */
export function isWorkspaceSpec(spec) {
  return String(spec ?? "").trim().startsWith("workspace:");
}

/**
 * Determine whether a dependency specification points to a local filesystem directory path.
 *
 * @param {string} spec - Dependency specifier string.
 * @returns {boolean} `true` if `spec` is a relative (`./`, `../`) or absolute (`/`) path.
 */
export function isLocalPathSpec(spec) {
  const s = String(spec ?? "").trim();
  return s.startsWith("./") || s.startsWith("../") || s.startsWith("/") || /^[A-Za-z]:[\\/]/.test(s);
}

/**
 * Split a dependency specification into `[base, ref]` while preserving `git@host:...` prefixes.
 *
 * @param {string} spec - Raw specifier (for example `"github.com/org/pkg@^1.2.0"` or `"uplift@^0.1.0"`).
 * @returns {{base: string, ref: string}} Split base source and optional ref/constraint.
 */
export function splitSpec(spec) {
  const s = String(spec ?? "").trim();
  if (!s) return { base: "", ref: "" };
  if (isLocalPathSpec(s) || isWorkspaceSpec(s)) {
    return { base: s, ref: "" };
  }
  const searchStart = s.startsWith("git@") ? 4 : s.startsWith("ssh://git@") ? 10 : 0;
  const atIdx = s.lastIndexOf("@");
  if (atIdx > searchStart) {
    return {
      base: s.slice(0, atIdx).trim(),
      ref: s.slice(atIdx + 1).trim(),
    };
  }
  return { base: s, ref: "" };
}

/**
 * Normalize equivalent remote repository URLs to a single canonical source key.
 * Collapses `github.com/Org/Pkg`, `https://GitHub.com/Org/Pkg.git`, `git@github.com:Org/Pkg.git`,
 * and `ssh://git@github.com/Org/Pkg.git` into `github.com/Org/Pkg`.
 *
 * @param {string} rawBase - Repository URL or shorthand without `@ref`.
 * @returns {string} Canonical source identifier.
 */
export function canonicalRemoteBase(rawBase) {
  let s = String(rawBase ?? "").trim().replace(/\/+$/, "");
  if (!s) return "";

  if (/^file:\/\//i.test(s)) {
    let p = s.replace(/^file:\/\//i, "").replace(/\.git$/i, "").replace(/\\/g, "/");
    p = p.replace(/^\/+/, "");
    return `local/${p.replace(/:/g, "")}`;
  }

  if (s.startsWith("ssh://")) s = s.slice(6);
  if (s.startsWith("git@")) s = s.slice(4).replace(":", "/");
  s = s.replace(/^https?:\/\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "");

  const slash = s.indexOf("/");
  if (slash > 0) {
    return `${s.slice(0, slash).toLowerCase()}/${s.slice(slash + 1)}`;
  }
  return s.toLowerCase();
}

/**
 * Infer a short package alias from a repository URL, path, or registry specifier.
 *
 * @param {string} spec - Raw dependency specifier.
 * @returns {string} Inferred lowercase package name.
 */
export function inferNameFromSpec(spec) {
  const { base } = splitSpec(spec);
  if (!base) return "";
  const cleaned = base.replace(/\.git$/i, "").replace(/\/+$/, "");
  const segments = cleaned.split(/[/:\\]/).filter(Boolean);
  const last = segments[segments.length - 1] || "";
  return last.toLowerCase().replace(/[^a-z0-9._-]/g, "");
}
