/**
 * @fileoverview SemVer 2.0.0 parser, comparator, constraint evaluator, and version selector.
 * Supports exact pins, caret (`^`), tilde (`~`), relational comparators (`>=`, `<=`, `>`, `<`, `=`),
 * wildcards (`*`, `1.x`, `1.2.x`), hyphen ranges (`1.0.0 - 2.0.0`), compound AND expressions,
 * OR unions (`||`), strict pre-1.0 caret semantics, pre-release opt-in rules, and both
 * Highest-Compatible and Minimum Version Selection (MVS) resolution strategies.
 */

/**
 * Compare two strings lexicographically using deterministic ASCII code point order.
 *
 * @param {string} a - First string to compare.
 * @param {string} b - Second string to compare.
 * @returns {number} `-1` if `a < b`, `1` if `a > b`, or `0` if equal.
 */
export function asciiCompare(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Parse a SemVer 2.0.0 version string (with optional leading `v` and build metadata).
 *
 * @param {string} raw - Raw version or Git tag string (for example `"v1.2.3-rc.1+build.5"`).
 * @returns {{raw: string, major: number, minor: number, patch: number, pre: string[], build: string, normalized: string} | null}
 *   Parsed SemVer object, or `null` if the input is not a valid SemVer string.
 */
export function parseSemVer(raw) {
  const trimmed = String(raw ?? "").trim();
  const match = trimmed.match(
    /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/
  );
  if (!match) return null;

  const major = Number(match[1]);
  const minor = match[2] !== undefined ? Number(match[2]) : 0;
  const patch = match[3] !== undefined ? Number(match[3]) : 0;
  const preStr = match[4] || "";
  const build = match[5] || "";
  const pre = preStr ? preStr.split(".") : [];

  if (pre.some((id) => id.length === 0)) return null;

  const normalized = `${major}.${minor}.${patch}${preStr ? `-${preStr}` : ""}`;
  return { raw: trimmed, major, minor, patch, pre, build, normalized };
}

/**
 * Format a parsed SemVer object into canonical `major.minor.patch[-pre]` form.
 *
 * @param {{major: number, minor: number, patch: number, pre?: string[]}} sv - Parsed SemVer object.
 * @returns {string} Canonical SemVer string without leading `v`.
 */
export function formatSemVer(sv) {
  const pre = Array.isArray(sv.pre) && sv.pre.length > 0 ? `-${sv.pre.join(".")}` : "";
  return `${sv.major}.${sv.minor}.${sv.patch}${pre}`;
}

/**
 * Compare two parsed SemVer 2.0.0 versions in ascending precedence order.
 * Implements SemVer 2.0.0 section 11 including numeric vs lexical pre-release identifiers.
 *
 * @param {{major: number, minor: number, patch: number, pre: string[]}} a - First parsed version.
 * @param {{major: number, minor: number, patch: number, pre: string[]}} b - Second parsed version.
 * @returns {number} Negative if `a < b`, positive if `a > b`, or `0` if equal precedence.
 */
export function compareSemVer(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;

  const aPre = a.pre || [];
  const bPre = b.pre || [];
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const idA = aPre[i];
    const idB = bPre[i];
    if (idA === idB) continue;
    const numA = /^\d+$/.test(idA) ? Number(idA) : null;
    const numB = /^\d+$/.test(idB) ? Number(idB) : null;
    if (numA !== null && numB !== null) return numA - numB;
    if (numA !== null) return -1;
    if (numB !== null) return 1;
    return asciiCompare(idA, idB);
  }
  return aPre.length - bPre.length;
}

/**
 * Compare two parsed SemVer 2.0.0 versions in descending precedence order (newest first).
 *
 * @param {{major: number, minor: number, patch: number, pre: string[]}} a - First parsed version.
 * @param {{major: number, minor: number, patch: number, pre: string[]}} b - Second parsed version.
 * @returns {number} Negative if `a > b`, positive if `a < b`, or `0` if equal.
 */
export function compareSemVerDesc(a, b) {
  return compareSemVer(b, a);
}

/**
 * Determine whether a raw specifier string represents a SemVer range rather than an exact pin or branch.
 *
 * @param {string} expr - Version or range expression.
 * @returns {boolean} `true` if `expr` contains range operators, wildcards, or unions.
 */
export function isSemVerRange(expr) {
  const s = String(expr ?? "").trim();
  if (!s) return false;
  if (s === "*" || s === "x" || s === "X") return true;
  if (/[\^~><=,|\s]/.test(s)) return true;
  if (/(?:^|\.)[xX*](?:$|\.)/.test(s)) return true;
  return false;
}

/**
 * Parse a partial version tuple (`1`, `1.2`, `1.2.3-rc.1`, `1.x`) used inside range atoms.
 *
 * @param {string} raw - Partial version token.
 * @returns {{major: number | null, minor: number | null, patch: number | null, pre: string[], parts: number} | null}
 *   Parsed tuple or `null` if invalid.
 */
function parsePartialVersion(raw) {
  const cleaned = String(raw ?? "").trim().replace(/^v/, "");
  if (!cleaned) return null;
  if (cleaned === "*" || cleaned === "x" || cleaned === "X") {
    return { major: null, minor: null, patch: null, pre: [], parts: 0 };
  }
  const m = cleaned.match(
    /^(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
  );
  if (!m) return null;
  const toNum = (tok) => (tok === undefined || tok === "x" || tok === "X" || tok === "*" ? null : Number(tok));
  const major = toNum(m[1]);
  const minor = toNum(m[2]);
  const patch = toNum(m[3]);
  const pre = m[4] ? m[4].split(".") : [];
  if (pre.some((id) => id.length === 0)) return null;
  const parts = major === null ? 0 : minor === null ? 1 : patch === null ? 2 : 3;
  return { major, minor, patch, pre, parts };
}

/**
 * Construct a parsed SemVer object from explicit numeric components.
 *
 * @param {number} major - Major version number.
 * @param {number} minor - Minor version number.
 * @param {number} patch - Patch version number.
 * @param {string[]} [pre=[]] - Optional pre-release identifiers.
 * @returns {{raw: string, major: number, minor: number, patch: number, pre: string[], build: string, normalized: string}}
 *   Synthesized SemVer record.
 */
function makeSemVer(major, minor, patch, pre = []) {
  const preStr = pre.length > 0 ? `-${pre.join(".")}` : "";
  const normalized = `${major}.${minor}.${patch}${preStr}`;
  return { raw: normalized, major, minor, patch, pre, build: "", normalized };
}

/**
 * Expand a single comparator atom (such as `^1.2.3`, `~0.2.0`, `1.x`, `>=1.0.0`) into primitive comparators.
 *
 * @param {string} atom - Single non-empty range atom.
 * @returns {Array<{op: string, version: {major: number, minor: number, patch: number, pre: string[]}, hasPre: boolean}> | null}
 *   Array of primitive `{op, version, hasPre}` bounds, or `null` if the atom is malformed.
 */
function expandAtom(atom) {
  const s = atom.trim();
  if (!s || s === "*" || s === "x" || s === "X") {
    return [{ op: "*", version: makeSemVer(0, 0, 0), hasPre: false }];
  }

  const opMatch = s.match(/^(>=|<=|>|<|=|\^|~)\s*(.+)$/);
  const op = opMatch ? opMatch[1] : "=";
  const targetStr = opMatch ? opMatch[2] : s;
  const p = parsePartialVersion(targetStr);
  if (!p) return null;

  if (p.parts === 0) {
    return [{ op: "*", version: makeSemVer(0, 0, 0), hasPre: false }];
  }

  const major = p.major ?? 0;
  const minor = p.minor ?? 0;
  const patch = p.patch ?? 0;
  const lower = makeSemVer(major, minor, patch, p.pre);
  const hasPre = p.pre.length > 0;

  if (op === "^") {
    let upper;
    if (major > 0) {
      upper = makeSemVer(major + 1, 0, 0);
    } else if (p.parts === 1) {
      upper = makeSemVer(1, 0, 0);
    } else if (minor > 0 || p.parts === 2) {
      upper = makeSemVer(0, minor + 1, 0);
    } else {
      upper = makeSemVer(0, 0, patch + 1);
    }
    return [
      { op: ">=", version: lower, hasPre },
      { op: "<", version: upper, hasPre: false },
    ];
  }

  if (op === "~") {
    const upper = p.parts === 1 ? makeSemVer(major + 1, 0, 0) : makeSemVer(major, minor + 1, 0);
    return [
      { op: ">=", version: lower, hasPre },
      { op: "<", version: upper, hasPre: false },
    ];
  }

  if (op === "=" && p.parts < 3) {
    const upper = p.parts === 1 ? makeSemVer(major + 1, 0, 0) : makeSemVer(major, minor + 1, 0);
    return [
      { op: ">=", version: lower, hasPre },
      { op: "<", version: upper, hasPre: false },
    ];
  }

  if (op === ">" && p.parts < 3) {
    const next = p.parts === 1 ? makeSemVer(major + 1, 0, 0) : makeSemVer(major, minor + 1, 0);
    return [{ op: ">=", version: next, hasPre: false }];
  }

  if (op === "<=" && p.parts < 3) {
    const next = p.parts === 1 ? makeSemVer(major + 1, 0, 0) : makeSemVer(major, minor + 1, 0);
    return [{ op: "<", version: next, hasPre: false }];
  }

  return [{ op, version: lower, hasPre }];
}

/**
 * Parse a single AND clause (which may be a hyphen range `a - b` or space/comma separated atoms).
 *
 * @param {string} clause - Single branch of an OR union.
 * @returns {Array<{op: string, version: {major: number, minor: number, patch: number, pre: string[]}, hasPre: boolean}> | null}
 *   Flat array of primitive comparators, or `null` if syntax is invalid.
 */
function parseAndClause(clause) {
  const trimmed = clause.trim();
  if (!trimmed) return null;

  const hyphen = trimmed.match(/^([^\s,]+)\s+-\s+([^\s,]+)$/);
  if (hyphen) {
    const left = expandAtom(`>=${hyphen[1]}`);
    const right = expandAtom(`<=${hyphen[2]}`);
    if (!left || !right) return null;
    return [...left, ...right];
  }

  // Normalize spaces after operators (`>= 1.0.0` -> `>=1.0.0`) before splitting tokens.
  const normalized = trimmed.replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1");
  const tokens = normalized.split(/[\s,]+/).filter(Boolean);
  if (tokens.length === 0) return null;

  const comparators = [];
  for (const tok of tokens) {
    const expanded = expandAtom(tok);
    if (!expanded) return null;
    comparators.push(...expanded);
  }
  return comparators;
}

/**
 * Parse a full SemVer range expression into disjunctive normal form (array of AND clauses).
 *
 * @param {string} rangeExpr - SemVer range string (supports `||`, commas, spaces, hyphens, `^`, `~`, wildcards).
 * @returns {Array<Array<{op: string, version: {major: number, minor: number, patch: number, pre: string[]}, hasPre: boolean}>> | null}
 *   Parsed OR-of-AND comparators, or `null` if invalid.
 */
export function parseRange(rangeExpr) {
  const raw = String(rangeExpr ?? "").trim();
  if (!raw) return null;
  const branches = raw.split("||");
  const parsed = [];
  for (const br of branches) {
    const clause = parseAndClause(br);
    if (!clause) return null;
    parsed.push(clause);
  }
  return parsed;
}

/**
 * Evaluate whether a single parsed SemVer version satisfies one primitive comparator.
 *
 * @param {{major: number, minor: number, patch: number, pre: string[]}} v - Candidate version.
 * @param {{op: string, version: {major: number, minor: number, patch: number, pre: string[]}}} cmp - Primitive comparator.
 * @returns {boolean} `true` if `v` satisfies `cmp`.
 */
function matchesComparator(v, cmp) {
  if (cmp.op === "*") return true;
  const diff = compareSemVer(v, cmp.version);
  switch (cmp.op) {
    case "=":
      return diff === 0;
    case ">=":
      return diff >= 0;
    case "<=":
      return diff <= 0;
    case ">":
      return diff > 0;
    case "<":
      return diff < 0;
    default:
      return false;
  }
}

/**
 * Test whether a version string or parsed SemVer object satisfies a SemVer range expression.
 * Pre-release versions only match an AND clause when `allowPrerelease` is enabled or a comparator
 * in that clause explicitly declares a pre-release on the same `major.minor.patch` tuple.
 *
 * @param {string | {major: number, minor: number, patch: number, pre: string[]}} version - Candidate version.
 * @param {string} rangeExpr - SemVer constraint expression.
 * @param {{allowPrerelease?: boolean}} [opts={}] - Evaluation options.
 * @returns {boolean} `true` if the version satisfies `rangeExpr`.
 */
export function satisfies(version, rangeExpr, opts = {}) {
  const sv = typeof version === "string" ? parseSemVer(version) : version;
  if (!sv) return false;
  const clauses = parseRange(rangeExpr);
  if (!clauses) return false;

  const isPre = Array.isArray(sv.pre) && sv.pre.length > 0;

  for (const clause of clauses) {
    let ok = true;
    for (const cmp of clause) {
      if (!matchesComparator(sv, cmp)) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;

    if (isPre && !opts.allowPrerelease) {
      const optedIn = clause.some(
        (cmp) =>
          cmp.hasPre &&
          cmp.version.major === sv.major &&
          cmp.version.minor === sv.minor &&
          cmp.version.patch === sv.patch
      );
      if (!optedIn) continue;
    }
    return true;
  }
  return false;
}

/**
 * Sort an array of version or tag strings in descending SemVer order (newest first).
 * Non-SemVer entries are filtered out.
 *
 * @param {string[]} versions - Unsorted version or Git tag strings.
 * @returns {string[]} Deduplicated SemVer strings sorted newest-first.
 */
export function sortVersionsDesc(versions) {
  const seen = new Set();
  const parsed = [];
  for (const raw of versions || []) {
    const sv = parseSemVer(raw);
    if (!sv || seen.has(sv.raw)) continue;
    seen.add(sv.raw);
    parsed.push(sv);
  }
  parsed.sort(compareSemVerDesc);
  return parsed.map((sv) => sv.raw);
}

/**
 * Sort an array of version or tag strings in ascending SemVer order (oldest first).
 * Non-SemVer entries are filtered out.
 *
 * @param {string[]} versions - Unsorted version or Git tag strings.
 * @returns {string[]} Deduplicated SemVer strings sorted oldest-first.
 */
export function sortVersionsAsc(versions) {
  return sortVersionsDesc(versions).reverse();
}

/**
 * Return all versions from a candidate list that simultaneously satisfy every constraint in `constraints`.
 *
 * @param {string[]} versions - Available version or tag strings.
 * @param {string[]} constraints - List of SemVer constraints that must all hold.
 * @param {{allowPrerelease?: boolean}} [opts={}] - Evaluation options.
 * @returns {string[]} Matching versions sorted in descending SemVer order.
 */
export function intersectConstraints(versions, constraints, opts = {}) {
  const sorted = sortVersionsDesc(versions);
  const active = (constraints || []).map((c) => String(c || "").trim()).filter(Boolean);
  if (active.length === 0) return sorted;

  return sorted.filter((ver) => active.every((expr) => satisfies(ver, expr, opts)));
}

/**
 * Select a single version matching all constraints under the configured resolution strategy.
 * Supports `"highest"` (Cargo/uv/pnpm/yarn default) and `"mvs"` (Go Minimum Version Selection),
 * as well as lockfile pin preservation via `preferVersion`.
 *
 * @param {string[]} versions - Available version or tag strings.
 * @param {string[]} constraints - SemVer constraints that must all be satisfied.
 * @param {{strategy?: "highest" | "mvs", preferVersion?: string, allowPrerelease?: boolean}} [opts={}] - Selection options.
 * @returns {string | null} Selected version tag, or `null` if no version satisfies all constraints.
 */
export function selectVersion(versions, constraints, opts = {}) {
  const matches = intersectConstraints(versions, constraints, opts);
  if (matches.length === 0) return null;

  if (opts.preferVersion) {
    const prefSv = parseSemVer(opts.preferVersion);
    if (prefSv) {
      const exactMatch = matches.find((m) => {
        const ms = parseSemVer(m);
        return ms && compareSemVer(ms, prefSv) === 0;
      });
      if (exactMatch) return exactMatch;
    }
  }

  if (opts.strategy === "mvs") {
    return matches[matches.length - 1];
  }
  return matches[0];
}

/**
 * Classify the SemVer delta between a currently installed version and a target version.
 *
 * @param {string} currentRaw - Current version string.
 * @param {string} targetRaw - Candidate target version string.
 * @returns {"up-to-date" | "patch" | "minor" | "major" | "prerelease" | "downgrade" | "unknown"}
 *   Semantic upgrade classification.
 */
export function classifyUpgrade(currentRaw, targetRaw) {
  const cur = parseSemVer(currentRaw);
  const tgt = parseSemVer(targetRaw);
  if (!cur || !tgt) return "unknown";
  const cmp = compareSemVer(cur, tgt);
  if (cmp === 0) return "up-to-date";
  if (cmp > 0) return "downgrade";
  if (tgt.pre.length > 0) return "prerelease";
  if (tgt.major > cur.major) return "major";
  if (tgt.minor > cur.minor) return "minor";
  return "patch";
}

/**
 * Compute a SemVer constraint string corresponding to a requested upgrade ceiling.
 *
 * @param {string} currentRaw - Current pinned or installed version.
 * @param {"patch" | "minor" | "major" | "latest"} level - Desired upgrade scope.
 * @returns {string} SemVer constraint restricting upgrades to the requested level.
 */
export function constraintForLevel(currentRaw, level) {
  const cur = parseSemVer(currentRaw);
  if (!cur || level === "major" || level === "latest") return "*";
  if (level === "patch") return `~${cur.major}.${cur.minor}.${cur.patch}`;
  return `^${cur.major}.${cur.minor}.${cur.patch}`;
}
