/**
 * @fileoverview Deterministic package search ranking, category filtering, and
 * popular recommendation helpers shared by the upkg registry CLI and web UI.
 */

/** Canonical display order for category filter tabs. */
export const CATEGORY_ORDER = [
  "Web",
  "Database",
  "Data",
  "AI/ML",
  "Math",
  "Graphics",
  "Visualization",
  "Audio",
  "CLI",
  "GUI",
  "Runtime",
  "Networking",
  "Game",
  "Tooling",
];

/** Curated flagship package priority order used for empty-state recommendations. */
export const FEATURED_PACKAGES = [
  "uplift",
  "up.orm",
  "up.num",
  "up.ml",
  "up.data",
  "wrapup",
  "upkit",
  "upterm",
];

/**
 * Determine whether a package belongs to the official `up` organization.
 *
 * @param {{official?: boolean, owner?: string}} pkg - Package record.
 * @returns {boolean} `true` when the package is officially maintained.
 */
export function isOfficialPackage(pkg) {
  if (!pkg) return false;
  if (typeof pkg.official === "boolean") return pkg.official;
  return String(pkg.owner || "").toLowerCase() === "kennethanceyer";
}

/**
 * Build the deduplicated category filter list starting with `"All"`, ensuring every
 * category present in `packages` is represented in canonical order.
 *
 * @param {Array<{category?: string}>} packages - Indexed package list.
 * @returns {string[]} Ordered category names starting with `"All"`.
 */
export function getAvailableCategories(packages) {
  const present = new Set();
  for (const pkg of packages || []) {
    if (pkg && pkg.category) present.add(pkg.category);
  }
  const ordered = ["All"];
  for (const cat of CATEGORY_ORDER) {
    if (present.has(cat)) {
      ordered.push(cat);
      present.delete(cat);
    }
  }
  const extras = Array.from(present).sort();
  return ordered.concat(extras);
}

/**
 * Score how well a package matches a tokenized search query.
 * Higher scores indicate stronger relevance; `0` means no match.
 *
 * @param {Record<string, unknown>} pkg - Package record.
 * @param {string} rawQuery - User search input.
 * @returns {number} Non-negative relevance score.
 */
export function scorePackageMatch(pkg, rawQuery) {
  const q = String(rawQuery || "").trim().toLowerCase();
  if (!q) return 1;

  const tokens = q.split(/\s+/).filter(Boolean);
  const name = String(pkg.name || "").toLowerCase();
  const category = String(pkg.category || "").toLowerCase();
  const owner = String(pkg.owner || "").toLowerCase();
  const desc = String(pkg.description || "").toLowerCase();
  const installCmd = String(pkg.installCmd || "").toLowerCase();
  const topics = Array.isArray(pkg.topics) ? pkg.topics.map((t) => String(t).toLowerCase()) : [];
  const topicHay = topics.join(" ");
  const fullHay = `${name} ${category} ${owner} ${topicHay} ${desc} ${installCmd}`;

  for (const tok of tokens) {
    if (!fullHay.includes(tok)) return 0;
  }

  let score = 0;
  if (name === q) score += 160;
  else if (name.startsWith(q)) score += 110;
  else if (name.includes(q)) score += 75;

  for (const tok of tokens) {
    if (name === tok) score += 80;
    else if (name.startsWith(tok)) score += 50;
    else if (name.includes(tok)) score += 35;

    if (category === tok || topics.includes(tok)) score += 40;
    else if (category.includes(tok) || topicHay.includes(tok)) score += 22;

    if (owner.includes(tok)) score += 14;
    if (desc.includes(tok)) score += 12;
  }

  if (isOfficialPackage(pkg)) score += 4;
  return score;
}

/**
 * Filter and rank packages by search query, category, and sort mode.
 *
 * @param {Array<Record<string, unknown>>} packages - Full indexed package list.
 * @param {{query?: string, category?: string, sortBy?: "relevance" | "name" | "stars" | "updated"}} [opts={}] - Filter options.
 * @returns {Array<Record<string, unknown>>} Filtered and deterministically sorted packages.
 */
export function filterAndRankPackages(packages, opts = {}) {
  const query = String(opts.query || "").trim();
  const category = opts.category || "All";
  const sortBy = opts.sortBy || (query ? "relevance" : "name");

  const scored = [];
  for (const pkg of packages || []) {
    if (category !== "All" && pkg.category !== category) continue;
    const score = scorePackageMatch(pkg, query);
    if (score <= 0) continue;
    scored.push({ pkg, score });
  }

  scored.sort((a, b) => {
    if (query && (sortBy === "relevance" || sortBy === "name")) {
      if (b.score !== a.score) return b.score - a.score;
    }
    if (sortBy === "stars") {
      const diff = (Number(b.pkg.stars) || 0) - (Number(a.pkg.stars) || 0);
      if (diff !== 0) return diff;
    }
    if (sortBy === "updated") {
      const cmp = String(b.pkg.updatedAt || "").localeCompare(String(a.pkg.updatedAt || ""));
      if (cmp !== 0) return cmp;
    }
    return String(a.pkg.name || "").localeCompare(String(b.pkg.name || ""));
  });

  return scored.map((entry) => entry.pkg);
}

/**
 * Return top popular / featured packages for zero-result search empty states.
 *
 * @param {Array<Record<string, unknown>>} packages - Full indexed package list.
 * @param {number} [limit=5] - Maximum number of recommendations to return.
 * @returns {Array<Record<string, unknown>>} Recommended packages.
 */
export function getPopularPackages(packages, limit = 5) {
  const list = Array.isArray(packages) ? packages.slice() : [];
  list.sort((a, b) => {
    const starDiff = (Number(b.stars) || 0) - (Number(a.stars) || 0);
    if (starDiff !== 0) return starDiff;
    const ia = FEATURED_PACKAGES.indexOf(String(a.name || ""));
    const ib = FEATURED_PACKAGES.indexOf(String(b.name || ""));
    const ra = ia >= 0 ? ia : 999;
    const rb = ib >= 0 ? ib : 999;
    if (ra !== rb) return ra - rb;
    return String(a.name || "").localeCompare(String(b.name || ""));
  });
  return list.slice(0, Math.max(0, limit));
}
