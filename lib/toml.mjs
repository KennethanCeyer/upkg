/**
 * @fileoverview Complete TOML value parser and serializer for `upkg.toml` and `up.lock`.
 * Handles basic/literal single-line and multiline strings (`"""..."""`, `'''...'''`),
 * full TOML escape sequences (`\b`, `\t`, `\n`, `\f`, `\r`, `\"`, `\\`, `\uXXXX`, `\UXXXXXXXX`),
 * `#` comment stripping inside and outside strings, nested inline tables, nested/multiline arrays,
 * CRLF normalization, and leading comment capture for round-trip preservation.
 */

/**
 * Strip unquoted inline `#` comments from a single TOML line while respecting
 * basic (`"`), literal (`'`), and triple-quoted (`"""`, `'''`) strings.
 *
 * @param {string} line - Raw line from a TOML file.
 * @returns {string} Line with trailing comment removed and outer whitespace trimmed.
 */
export function stripTomlComment(line) {
  const s = String(line ?? "");
  let inSingle = false;
  let inDouble = false;
  let inMultiSingle = false;
  let inMultiDouble = false;
  let escaped = false;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if ((inDouble || inMultiDouble) && ch === "\\") {
      escaped = true;
      continue;
    }
    if (!inSingle && !inDouble && !inMultiSingle && s.slice(i, i + 3) === '"""') {
      inMultiDouble = !inMultiDouble;
      i += 2;
      continue;
    }
    if (!inSingle && !inDouble && !inMultiDouble && s.slice(i, i + 3) === "'''") {
      inMultiSingle = !inMultiSingle;
      i += 2;
      continue;
    }
    if (!inMultiSingle && !inMultiDouble) {
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
      } else if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
      } else if (ch === "#" && !inSingle && !inDouble) {
        return s.slice(0, i).trim();
      }
    }
  }
  return s.trim();
}

/**
 * Decode TOML basic-string escape sequences including `\b`, `\t`, `\n`, `\f`, `\r`,
 * `\"`, `\\`, `\uXXXX`, and `\UXXXXXXXX`.
 *
 * @param {string} inner - Raw string body between quotes.
 * @param {boolean} [multiline=false] - Whether to also trim line-ending backslash continuations.
 * @returns {string} Decoded UTF-8 string.
 */
function decodeBasicEscapes(inner, multiline = false) {
  let s = multiline ? inner.replace(/\\\r?\n[ \t\r\n]*/g, "") : inner;
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch !== "\\" || i + 1 >= s.length) {
      out += ch;
      continue;
    }
    const next = s[++i];
    if (next === "b") out += "\b";
    else if (next === "t") out += "\t";
    else if (next === "n") out += "\n";
    else if (next === "f") out += "\f";
    else if (next === "r") out += "\r";
    else if (next === '"') out += '"';
    else if (next === "\\") out += "\\";
    else if (next === "u" && /^[0-9A-Fa-f]{4}$/.test(s.slice(i + 1, i + 5))) {
      out += String.fromCodePoint(parseInt(s.slice(i + 1, i + 5), 16));
      i += 4;
    } else if (next === "U" && /^[0-9A-Fa-f]{8}$/.test(s.slice(i + 1, i + 9))) {
      out += String.fromCodePoint(parseInt(s.slice(i + 1, i + 9), 16));
      i += 8;
    } else {
      out += `\\${next}`;
    }
  }
  return out;
}

/**
 * Unquote a TOML single-line or multiline basic/literal string literal.
 *
 * @param {string} raw - Raw TOML string token.
 * @returns {string} Unquoted string value.
 */
export function unquoteToml(raw) {
  const s = String(raw ?? "").trim();
  if (s.length >= 6 && s.startsWith('"""') && s.endsWith('"""')) {
    const inner = s.slice(3, -3).replace(/^\r?\n/, "");
    return decodeBasicEscapes(inner, true);
  }
  if (s.length >= 6 && s.startsWith("'''") && s.endsWith("'''")) {
    return s.slice(3, -3).replace(/^\r?\n/, "");
  }
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return decodeBasicEscapes(s.slice(1, -1), false);
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1);
  }
  return s;
}

/**
 * Quote a string value as a valid TOML double-quoted string literal.
 *
 * @param {string} value - Plain string value.
 * @returns {string} Escaped TOML string literal.
 */
export function quoteToml(value) {
  const escaped = String(value ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\x08/g, "\\b")
    .replace(/\f/g, "\\f")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t");
  return `"${escaped}"`;
}

/**
 * Format a TOML key, quoting it whenever it contains characters outside bare key syntax.
 *
 * @param {string} key - Manifest key name.
 * @returns {string} Bare or double-quoted TOML key.
 */
export function formatTomlKey(key) {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : quoteToml(key);
}

/**
 * Split a comma-delimited TOML inner body (array or inline table) at depth 0,
 * respecting quoted strings, nested arrays, and nested inline tables.
 *
 * @param {string} inner - Body inside `[...]` or `{...}`.
 * @returns {string[]} Top-level trimmed element tokens.
 */
function splitTopLevelTokens(inner) {
  const parts = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (inDouble && ch === "\\") {
      cur += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      cur += ch;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      cur += ch;
    } else if (!inSingle && !inDouble && ch === "[") {
      bracketDepth++;
      cur += ch;
    } else if (!inSingle && !inDouble && ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      cur += ch;
    } else if (!inSingle && !inDouble && ch === "{") {
      braceDepth++;
      cur += ch;
    } else if (!inSingle && !inDouble && ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      cur += ch;
    } else if (ch === "," && !inSingle && !inDouble && bracketDepth === 0 && braceDepth === 0) {
      const tok = cur.trim();
      if (tok) parts.push(tok);
      cur = "";
    } else {
      cur += ch;
    }
  }
  const tail = cur.trim();
  if (tail) parts.push(tail);
  return parts;
}

/**
 * Parse a TOML primitive or composite value (string, boolean, number, array, or nested inline table).
 *
 * @param {string} raw - Raw TOML value expression.
 * @returns {string | boolean | number | unknown[] | Record<string, unknown>} Parsed JavaScript value.
 */
export function parseTomlValue(raw) {
  const s = String(raw ?? "").trim();
  if (s === "true") return true;
  if (s === "false") return false;
  if (s.startsWith("[") && s.endsWith("]")) return parseTomlArray(s);
  if (s.startsWith("{") && s.endsWith("}")) return parseTomlInlineTable(s);
  if (s.startsWith('"') || s.startsWith("'")) return unquoteToml(s);
  if (/^[+-]?\d[\d_]*(\.\d[\d_]*)?$/.test(s)) {
    const num = Number(s.replace(/_/g, ""));
    if (Number.isFinite(num)) return num;
  }
  return unquoteToml(s);
}

/**
 * Parse a TOML array literal (`["a", "b"]`, nested arrays, or arrays of inline tables).
 *
 * @param {string} raw - TOML array literal.
 * @returns {unknown[]} Extracted array elements.
 */
export function parseTomlArray(raw) {
  const s = String(raw ?? "").trim();
  if (!s.startsWith("[") || !s.endsWith("]")) return [];
  const inner = s.slice(1, -1).trim();
  if (!inner) return [];
  return splitTopLevelTokens(inner).map((tok) => parseTomlValue(tok));
}

/**
 * Parse a TOML inline table literal, including nested inline tables and arrays
 * (for example `{ version = "^1.0.0", meta = { arch = "x64" }, features = ["simd"] }`).
 *
 * @param {string} raw - TOML inline table literal.
 * @returns {Record<string, unknown>} Parsed key-value map.
 */
export function parseTomlInlineTable(raw) {
  const s = String(raw ?? "").trim();
  if (!s.startsWith("{") || !s.endsWith("}")) return {};
  const inner = s.slice(1, -1).trim();
  if (!inner) return {};

  const out = {};
  for (const part of splitTopLevelTokens(inner)) {
    const eq = findUnquotedEquals(part);
    if (eq < 0) continue;
    const key = unquoteToml(part.slice(0, eq).trim());
    const valStr = part.slice(eq + 1).trim();
    if (key) out[key] = parseTomlValue(valStr);
  }
  return out;
}

/**
 * Locate the first unquoted `=` separator in a TOML key-value expression.
 *
 * @param {string} line - Trimmed TOML assignment line.
 * @returns {number} Zero-based index of `=`, or `-1` if not found.
 */
export function findUnquotedEquals(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "=" && !inSingle && !inDouble) return i;
  }
  return -1;
}

/**
 * Determine whether brackets/braces in a TOML value expression are balanced outside quoted strings.
 *
 * @param {string} str - Candidate TOML value string.
 * @param {"[" | "{"} openCh - Opening delimiter.
 * @param {"]" | "}"} closeCh - Closing delimiter.
 * @returns {boolean} `true` when delimiter nesting depth returns to zero.
 */
function isBalanced(str, openCh, closeCh) {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === openCh) depth++;
      else if (ch === closeCh) depth--;
    }
  }
  return depth <= 0;
}

/**
 * Consume continuation lines for multiline TOML values (`"""..."""`, `'''...'''`, `[...]`, `{...}`).
 *
 * @param {string[]} lines - All normalized lines of the TOML document.
 * @param {number} nextIndex - Index of the line immediately after the assignment line.
 * @param {string} initialVal - Initial value portion from the assignment line.
 * @returns {{value: string, nextIndex: number}} Complete raw value token and updated line cursor.
 */
export function collectMultilineValue(lines, nextIndex, initialVal) {
  let val = initialVal;
  let i = nextIndex;

  if ((val.startsWith('"""') && !(val.length >= 6 && val.endsWith('"""'))) ||
      (val.startsWith("'''") && !(val.length >= 6 && val.endsWith("'''")))) {
    const delim = val.slice(0, 3);
    while (i < lines.length) {
      const rawLine = lines[i++];
      const endIdx = rawLine.indexOf(delim);
      if (endIdx >= 0) {
        val += `\n${rawLine.slice(0, endIdx + 3)}`;
        break;
      }
      val += `\n${rawLine}`;
    }
    return { value: val, nextIndex: i };
  }

  if (val.startsWith("[") && !isBalanced(val, "[", "]")) {
    while (i < lines.length && !isBalanced(val, "[", "]")) {
      const next = stripTomlComment(lines[i++]);
      if (next) val += ` ${next}`;
    }
    return { value: val, nextIndex: i };
  }

  if (val.startsWith("{") && !isBalanced(val, "{", "}")) {
    while (i < lines.length && !isBalanced(val, "{", "}")) {
      const next = stripTomlComment(lines[i++]);
      if (next) val += ` ${next}`;
    }
    return { value: val, nextIndex: i };
  }

  return { value: val, nextIndex: i };
}

/**
 * Extract leading `#` header comment lines from a TOML document for round-trip preservation.
 *
 * @param {string} tomlText - Raw TOML document text.
 * @returns {string[]} Leading comment lines (trimmed, preserving `#` prefix).
 */
export function extractLeadingComments(tomlText) {
  const lines = String(tomlText ?? "").replace(/\r\n/g, "\n").split("\n");
  const comments = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) {
      if (comments.length > 0) break;
      continue;
    }
    if (t.startsWith("#")) comments.push(t);
    else break;
  }
  return comments;
}
