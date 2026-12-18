import assert from "node:assert/strict";
import test from "node:test";

import {
  parseManifest,
  parseTomlArray,
  parseTomlInlineTable,
  parseTomlValue,
  quoteToml,
  serializeManifest,
  stripTomlComment,
  unquoteToml,
} from "../lib/manifest.mjs";
import { collectMultilineValue, extractLeadingComments, findUnquotedEquals } from "../lib/toml.mjs";

test("toml 01: multiline basic string trims leading newline, handles line-ending backslash, and decodes escapes", () => {
  const raw = '"""\nHello \\\n  World\\n\\t\\b\\f\\r\\"\\\\\\u0041\\U0001F680"""';
  assert.equal(unquoteToml(raw), 'Hello World\n\t\b\f\r"\\A🚀');
});

test("toml 02: multiline literal string preserves backslashes and hash characters verbatim", () => {
  const raw = "'''\nC:\\Users\\demo # not a comment\nline 2'''";
  assert.equal(unquoteToml(raw), "C:\\Users\\demo # not a comment\nline 2");
});

test("toml 03: quoteToml round-trips backspace, formfeed, CR, LF, tab, quotes, and backslashes", () => {
  const input = 'a\bb\fc\rd\ne\tf"g\\h';
  const quoted = quoteToml(input);
  assert.equal(quoted, '"a\\bb\\fc\\rd\\ne\\tf\\"g\\\\h"');
  assert.equal(unquoteToml(quoted), input);
});

test("toml 04: stripTomlComment preserves # inside single, double, and triple-quoted strings", () => {
  assert.equal(stripTomlComment('desc = """hello # world""" # real comment'), 'desc = """hello # world"""');
  assert.equal(stripTomlComment("desc = '''hello # world''' # real comment"), "desc = '''hello # world'''");
  assert.equal(stripTomlComment('k = "a # b" # tail'), 'k = "a # b"');
  assert.equal(stripTomlComment("k = 'a # b' # tail"), "k = 'a # b'");
  assert.equal(stripTomlComment('k = "escaped \\" # ok" # tail'), 'k = "escaped \\" # ok"');
});

test("toml 05: nested inline tables with arrays, booleans, and numbers parse cleanly", () => {
  const raw = '{ version = "^1.2.0", nested = { arch = "x64", flags = ["a", "b"], retries = 3 }, enabled = true }';
  assert.deepEqual(parseTomlInlineTable(raw), {
    version: "^1.2.0",
    nested: { arch: "x64", flags: ["a", "b"], retries: 3 },
    enabled: true,
  });
});

test("toml 06: parseTomlValue handles booleans, underscored ints/floats, arrays, inline tables, and unknown escapes", () => {
  assert.equal(parseTomlValue("true"), true);
  assert.equal(parseTomlValue("false"), false);
  assert.equal(parseTomlValue("1_000"), 1000);
  assert.equal(parseTomlValue("3.14_15"), 3.1415);
  assert.deepEqual(parseTomlValue('["x", ["y", "z"]]'), ["x", ["y", "z"]]);
  assert.deepEqual(parseTomlValue("{ a = 1 }"), { a: 1 });
  assert.equal(unquoteToml('"unknown\\q"'), "unknown\\q");
});

test("toml 07: findUnquotedEquals ignores = inside single and double quoted keys", () => {
  assert.equal(findUnquotedEquals('"a=b" = "val"'), 6);
  assert.equal(findUnquotedEquals("'x=y' = 1"), 6);
  assert.equal(findUnquotedEquals('"a\\"b" = "c"'), 7);
  assert.equal(findUnquotedEquals("noequals"), -1);
});

test("toml 08: collectMultilineValue gathers multiline arrays, multiline inline tables, and triple-quoted strings", () => {
  const arrLines = ['members = [', '  "packages/a", # comment', '  "packages/b"', ']'];
  const arr = collectMultilineValue(arrLines, 1, "[");
  assert.deepEqual(parseTomlArray(arr.value), ["packages/a", "packages/b"]);

  const tblLines = ['dep = {', '  version = "^1.0.0",', '  nested = { ok = true }', '}'];
  const tbl = collectMultilineValue(tblLines, 1, "{");
  assert.deepEqual(parseTomlInlineTable(tbl.value), { version: "^1.0.0", nested: { ok: true } });

  const strLines = ['desc = """', "line one", 'line two"""'];
  const str = collectMultilineValue(strLines, 1, '"""');
  assert.equal(unquoteToml(str.value), "line one\nline two");
});

test("toml 09: CRLF manifest with multiline description, comments, and [features] parses accurately", () => {
  const crlf = [
    "# Project header comment",
    "# Managed carefully",
    "",
    "[package]",
    'name = "crlf-pkg"',
    'version = "1.0.0"',
    'description = """',
    "Line 1 # kept",
    'Line 2"""',
    "",
    "[features]",
    'default = ["json"]',
    'json = ["dep:serde"]',
    "",
    "[dependencies]",
    'core = { version = "^1.0.0", features = ["fast"], default-features = false }',
    "",
    "[dev-dependencies]",
    'bench = "bench@^0.1.0"',
    "",
    "[optional-dependencies]",
    'serde = "serde@^1.0.0"',
    "",
    "[peer-dependencies]",
    'rt = "^2.0.0"',
    "",
    "[build-dependencies]",
    'gen = "gen@^0.2.0"',
    "",
    "[resolutions]",
    'core = "1.2.0"',
  ].join("\r\n");

  const parsed = parseManifest(crlf);
  assert.equal(parsed.package.name, "crlf-pkg");
  assert.equal(parsed.package.description, "Line 1 # kept\nLine 2");
  assert.deepEqual(parsed.features, { default: ["json"], json: ["dep:serde"] });
  assert.equal(parsed.meta.defaultFeatures.core, false);
  assert.deepEqual(parsed.meta.features.core, ["fast"]);
  assert.equal(parsed.dev.bench, "bench@^0.1.0");
  assert.equal(parsed.optional.serde, "serde@^1.0.0");
  assert.equal(parsed.peer.rt, "^2.0.0");
  assert.equal(parsed.build.gen, "gen@^0.2.0");
  assert.equal(parsed.overrides.core, "1.2.0");
});

test("toml 10: serializeManifest preserves leading comments, [features], [resolution] single_version, and dep features", () => {
  const raw = [
    "# Top comment line 1",
    "# Top comment line 2",
    "",
    "[package]",
    'name = "rt-pkg"',
    'version = "0.2.0"',
    "",
    "[features]",
    'default = ["tls"]',
    'tls = ["dep:openssl"]',
    "",
    "[resolution]",
    'strategy = "highest"',
    "single_version = true",
    "",
    "[dependencies]",
    'http = { spec = "http@^1.0.0", features = ["http2"] }',
  ].join("\n");

  const parsed = parseManifest(raw);
  const rendered = serializeManifest(parsed, { preserveComments: true });
  assert.match(rendered, /^# Top comment line 1\n# Top comment line 2/);
  assert.match(rendered, /\[features\]\ndefault = \["tls"\]\ntls = \["dep:openssl"\]/);
  assert.match(rendered, /single_version = true/);
  assert.match(rendered, /http = \{ spec = "http@\^1\.0\.0", features = \["http2"\] \}/);

  const reparsed = parseManifest(rendered);
  assert.deepEqual(reparsed.features, parsed.features);
  assert.equal(reparsed.resolution.single_version, true);
  assert.deepEqual(reparsed.meta.features.http, ["http2"]);
});

test("toml 11: extractLeadingComments stops at first non-comment section and handles blank lines", () => {
  assert.deepEqual(extractLeadingComments("\n# a\n# b\n\n[package]\n# ignored"), ["# a", "# b"]);
  assert.deepEqual(extractLeadingComments("[package]\nname = 'x'"), []);
});

test("toml 12: workspace.dependencies inline table with features parses spec and features cleanly", () => {
  const raw = [
    "[package]",
    'name = "ws-root"',
    'version = "0.1.0"',
    "",
    "[workspace]",
    'members = ["packages/*"]',
    "",
    "[workspace.dependencies]",
    'serde = { version = "^1.0.0", features = ["derive"] }',
  ].join("\n");
  const parsed = parseManifest(raw);
  assert.equal(parsed.workspace.dependencies.serde, "serde@^1.0.0");
  assert.deepEqual(parsed.meta.features.serde, ["derive"]);
});

test("toml 13: [patch] section alias maps into overrides deterministically", () => {
  const parsed = parseManifest('[package]\nname = "p"\nversion = "0.1.0"\n\n[patch]\nfoo = "1.2.3"\n');
  assert.equal(parsed.overrides.foo, "1.2.3");
});

test("toml 14: inline table with escaped quotes and commas inside strings splits accurately", () => {
  const tbl = parseTomlInlineTable('{ msg = "hello, \\"world\\"", arr = ["a,b", "c"] }');
  assert.equal(tbl.msg, 'hello, "world"');
  assert.deepEqual(tbl.arr, ["a,b", "c"]);
});

test("toml 15: parseTomlArray handles empty, malformed, and trailing-comma arrays cleanly", () => {
  assert.deepEqual(parseTomlArray("[]"), []);
  assert.deepEqual(parseTomlArray('["a", "b",]'), ["a", "b"]);
  assert.deepEqual(parseTomlArray("not-an-array"), []);
});
