/**
 * @fileoverview Vercel Hobby serverless endpoint for `POST /api/submit`.
 * Strictly validates submitted payloads against injection, traversal, and prototype pollution,
 * confirms the target GitHub repository is public and contains `upkg.toml`, and dispatches
 * the GitHub Actions indexer workflow or returns a pre-filled registration issue URL.
 */

const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?\/[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?$/;
const MAX_BODY_BYTES = 16 * 1024;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_CATEGORIES = new Set([
  "",
  "Web",
  "CLI",
  "Runtime",
  "GUI",
  "Networking",
  "Tooling",
  "Math",
  "Graphics",
  "Audio",
  "Game",
  "AI/ML",
  "Data",
  "Database",
  "Visualization",
]);

/**
 * Normalize a GitHub repository URL or `owner/repo` string into canonical `owner/repo` form.
 *
 * @param {string} input - Raw user-submitted repository string.
 * @returns {string} Canonical `owner/repo` string.
 */
export function normalizeRepo(input) {
  return String(input || "")
    .trim()
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/^github\.com\//i, "")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/i, "");
}

/**
 * Validate whether a parsed JSON body is a safe plain object free of prototype-pollution keys.
 *
 * @param {unknown} obj - Candidate request body.
 * @returns {boolean} `true` when `obj` is a plain object with safe keys.
 */
export function isSafePayloadObject(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) return false;
  }
  return true;
}

/**
 * Validate that a normalized `owner/repo` slug contains no path traversal, control characters,
 * or malformed dot segments.
 *
 * @param {string} repo - Normalized repository slug.
 * @returns {boolean} `true` if `repo` is safe and syntactically valid.
 */
export function isSafeRepoSlug(repo) {
  if (!repo || repo.length > 140) return false;
  if (/[\x00-\x1f\x7f<>'"`\\]/.test(repo)) return false;
  if (repo.includes("..")) return false;
  return REPO_RE.test(repo);
}

/**
 * Handle `POST /api/submit` and `OPTIONS` preflight requests for package submission.
 *
 * @param {{method?: string, body?: string | {repo?: string, category?: string}}} req - Incoming HTTP request.
 * @param {{setHeader: (k: string, v: string) => void, status: (code: number) => {end: () => unknown, json: (body: object) => unknown}}} res - Outgoing HTTP response helper.
 * @param {{fetchImpl?: typeof fetch, dispatchToken?: string}} [deps={}] - Optional dependency overrides for testing.
 * @returns {Promise<unknown>} Response result.
 */
export default async function handler(req, res, deps = {}) {
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const token = deps.dispatchToken !== undefined ? deps.dispatchToken : (process.env.UPKG_DISPATCH_TOKEN || "");

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  let body = req.body;
  if (typeof body === "string") {
    if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) {
      return res.status(413).json({ ok: false, error: "Request body too large" });
    }
    try {
      body = JSON.parse(body);
    } catch {
      return res.status(400).json({ ok: false, error: "Invalid JSON body" });
    }
  }
  if (!isSafePayloadObject(body)) {
    return res.status(400).json({ ok: false, error: "Request body must be a plain JSON object" });
  }
  if (typeof body.repo !== "string") {
    return res.status(400).json({
      ok: false,
      error: "Enter a GitHub repository in owner/repo or https://github.com/owner/repo format.",
    });
  }

  const repo = normalizeRepo(body.repo);
  const category = typeof body.category === "string" ? body.category.trim() : "";

  if (!isSafeRepoSlug(repo)) {
    return res.status(400).json({
      ok: false,
      error: "Enter a GitHub repository in owner/repo or https://github.com/owner/repo format.",
    });
  }
  if (!ALLOWED_CATEGORIES.has(category)) {
    return res.status(400).json({ ok: false, error: "Unsupported category." });
  }

  const ghHeaders = {
    Accept: "application/vnd.github+json",
    "User-Agent": "upkg-submit/0.3.0 (+https://upkg.uplang.dev)",
  };
  if (token) {
    ghHeaders.Authorization = `Bearer ${token}`;
  }

  const metaResp = await fetchImpl(`https://api.github.com/repos/${repo}`, { headers: ghHeaders });
  if (!metaResp.ok) {
    return res.status(404).json({
      ok: false,
      error: `Public GitHub repository '${repo}' was not found.`,
    });
  }
  const meta = await metaResp.json();
  if (meta.private) {
    return res.status(400).json({ ok: false, error: "Only public GitHub repositories can be indexed." });
  }

  const branch = meta.default_branch || "main";
  const tomlResp = await fetchImpl(`https://raw.githubusercontent.com/${repo}/${branch}/upkg.toml`, {
    headers: { "User-Agent": "upkg-submit/0.3.0" },
  });
  if (!tomlResp.ok) {
    return res.status(400).json({
      ok: false,
      error: `Missing upkg.toml on branch '${branch}' in ${repo}. Run 'up pkg init' and push upkg.toml first.`,
    });
  }

  if (token) {
    const dispatchResp = await fetchImpl(
      "https://api.github.com/repos/KennethanCeyer/upkg/actions/workflows/index.yml/dispatches",
      {
        method: "POST",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "User-Agent": "upkg-submit/0.3.0",
        },
        body: JSON.stringify({ ref: "main", inputs: { repo, category } }),
      }
    );
    if (dispatchResp.ok) {
      return res.status(202).json({
        ok: true,
        queued: true,
        repo,
        message: `Verified upkg.toml in ${repo}. Indexing workflow queued — package will appear within ~1 minute.`,
      });
    }
  }

  const issueTitle = encodeURIComponent(`Register package: ${repo}`);
  const issueBody = encodeURIComponent(
    `Repository: https://github.com/${repo}\nCategory: ${category || "Auto"}\n\nVerified \`upkg.toml\` exists on branch \`${branch}\`.`
  );
  const issueUrl = `https://github.com/KennethanCeyer/upkg/issues/new?title=${issueTitle}&body=${issueBody}`;

  return res.status(200).json({
    ok: true,
    queued: false,
    repo,
    issueUrl,
    message: `Verified upkg.toml in ${repo}. Add the 'upkg' GitHub topic for automatic discovery, or submit via GitHub Issue.`,
  });
}
