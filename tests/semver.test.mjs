import assert from "node:assert/strict";
import test from "node:test";

import {
  asciiCompare,
  classifyUpgrade,
  compareSemVer,
  compareSemVerDesc,
  constraintForLevel,
  formatSemVer,
  intersectConstraints,
  isSemVerRange,
  parseRange,
  parseSemVer,
  satisfies,
  selectVersion,
  sortVersionsAsc,
  sortVersionsDesc,
} from "../lib/semver.mjs";

test("parseSemVer parses valid SemVer 2.0 strings and rejects malformed inputs", () => {
  const v = parseSemVer("v1.2.3-rc.1+build.42");
  assert.deepEqual(
    { major: v.major, minor: v.minor, patch: v.patch, pre: v.pre, build: v.build, normalized: v.normalized },
    { major: 1, minor: 2, patch: 3, pre: ["rc", "1"], build: "build.42", normalized: "1.2.3-rc.1" }
  );
  assert.equal(formatSemVer(v), "1.2.3-rc.1");
  assert.equal(formatSemVer(parseSemVer("2")), "2.0.0");
  assert.equal(parseSemVer("not-a-ver"), null);
  assert.equal(parseSemVer("1.2.3-alpha..1"), null);
  assert.equal(parseSemVer(""), null);
  assert.equal(asciiCompare("a", "a"), 0);
  assert.equal(asciiCompare("A", "a"), -1);
  assert.equal(asciiCompare("z", "a"), 1);
});

test("compareSemVer enforces SemVer 2.0 section 11 precedence and deterministic ASCII ordering", () => {
  const unsorted = [
    "v1.0.0",
    "v1.0.0-alpha",
    "v1.0.0-alpha.1",
    "v1.0.0-alpha.beta",
    "v1.0.0-beta",
    "v1.0.0-beta.2",
    "v1.0.0-beta.11",
    "v1.0.0-rc.1",
    "v1.0.0-Alpha",
    "v2.0.0",
    "v1.0.0-1",
    "invalid",
    "v1.0.0",
  ];
  assert.deepEqual(sortVersionsAsc(unsorted), [
    "v1.0.0-1",
    "v1.0.0-Alpha",
    "v1.0.0-alpha",
    "v1.0.0-alpha.1",
    "v1.0.0-alpha.beta",
    "v1.0.0-beta",
    "v1.0.0-beta.2",
    "v1.0.0-beta.11",
    "v1.0.0-rc.1",
    "v1.0.0",
    "v2.0.0",
  ]);
  assert.equal(sortVersionsDesc(unsorted)[0], "v2.0.0");
  assert.equal(compareSemVer(parseSemVer("1.0.0"), parseSemVer("1.0.0")), 0);
  assert.ok(compareSemVer(parseSemVer("1.1.0"), parseSemVer("1.0.9")) > 0);
  assert.ok(compareSemVer(parseSemVer("1.0.2"), parseSemVer("1.0.1")) > 0);
  assert.ok(compareSemVer(parseSemVer("1.0.0-alpha.1"), parseSemVer("1.0.0-alpha.beta")) < 0);
  assert.ok(compareSemVer(parseSemVer("1.0.0-alpha.beta"), parseSemVer("1.0.0-alpha.1")) > 0);
  assert.ok(compareSemVerDesc(parseSemVer("2.0.0"), parseSemVer("1.0.0")) < 0);
});

test("isSemVerRange and parseRange handle carets, tildes, wildcards, hyphens, compounds, and OR unions", () => {
  assert.equal(isSemVerRange(""), false);
  assert.equal(isSemVerRange("1.2.3"), false);
  assert.equal(isSemVerRange("*"), true);
  assert.equal(isSemVerRange("^1.2.3"), true);
  assert.equal(isSemVerRange("1.x"), true);
  assert.equal(isSemVerRange("1.2.*"), true);

  assert.equal(parseRange(""), null);
  assert.equal(parseRange("1.2.3 || "), null);
  assert.equal(parseRange("bad - 2.0.0"), null);
  assert.equal(parseRange("^notsemver"), null);

  // Caret semantics including strict pre-1.0 isolation
  assert.equal(satisfies("1.9.9", "^1.2.3"), true);
  assert.equal(satisfies("2.0.0", "^1.2.3"), false);
  assert.equal(satisfies("0.2.9", "^0.2.3"), true);
  assert.equal(satisfies("0.3.0", "^0.2.3"), false);
  assert.equal(satisfies("0.0.3", "^0.0.3"), true);
  assert.equal(satisfies("0.0.4", "^0.0.3"), false);
  assert.equal(satisfies("0.9.0", "^0"), true);
  assert.equal(satisfies("1.0.0", "^0"), false);
  assert.equal(satisfies("0.0.9", "^0.0"), true);
  assert.equal(satisfies("0.1.0", "^0.0"), false);

  // Tilde, partial exact, wildcards, relational comparators
  assert.equal(satisfies("1.2.9", "~1.2.3"), true);
  assert.equal(satisfies("1.3.0", "~1.2.3"), false);
  assert.equal(satisfies("1.9.0", "~1"), true);
  assert.equal(satisfies("2.0.0", "~1"), false);
  assert.equal(satisfies("1.2.9", "1.2"), true);
  assert.equal(satisfies("1.3.0", "1.2"), false);
  assert.equal(satisfies("1.9.0", "1.x"), true);
  assert.equal(satisfies("2.0.0", "1.x"), false);
  assert.equal(satisfies("2.0.0", ">1"), true);
  assert.equal(satisfies("1.9.0", ">1"), false);
  assert.equal(satisfies("1.9.9", "<=1"), true);
  assert.equal(satisfies("2.0.0", "<=1"), false);
  assert.equal(satisfies("1.2.5", ">= 1.0.0, < 1.3.0"), true);
  assert.equal(satisfies("1.3.0", ">= 1.0.0, < 1.3.0"), false);
  assert.equal(satisfies("1.5.0", "1.2.0 - 2.0.0"), true);
  assert.equal(satisfies("2.0.1", "1.2.0 - 2.0.0"), false);
  assert.equal(satisfies("2.1.0", "^1.0.0 || ^2.0.0"), true);
  assert.equal(satisfies("3.0.0", "^1.0.0 || ^2.0.0"), false);
  assert.equal(satisfies("1.2.3", "=1.2.3"), true);
  assert.equal(satisfies("1.2.4", "=1.2.3"), false);
  assert.equal(satisfies("1.2.3", "*"), true);
  assert.equal(satisfies("bad", "*"), false);
  assert.equal(satisfies("1.2.3", "bad"), false);

  // Pre-release opt-in rules
  assert.equal(satisfies("1.2.0-rc.1", "^1.0.0"), false);
  assert.equal(satisfies("1.2.0-rc.1", "^1.2.0-alpha.1"), true);
  assert.equal(satisfies("1.3.0-rc.1", "^1.2.0-alpha.1"), false);
  assert.equal(satisfies("1.3.0-rc.1", "^1.0.0", { allowPrerelease: true }), true);
});

test("selectVersion supports Highest-Compatible, MVS (Go-style), and lockfile pin preference", () => {
  const tags = ["v1.0.0", "v1.1.0", "v1.2.0", "v1.2.5", "v2.0.0"];
  assert.deepEqual(intersectConstraints(tags, ["^1.0.0", "~1.2.0"]), ["v1.2.5", "v1.2.0"]);
  assert.deepEqual(intersectConstraints(tags, []), ["v2.0.0", "v1.2.5", "v1.2.0", "v1.1.0", "v1.0.0"]);

  assert.equal(selectVersion(tags, ["^1.0.0"], { strategy: "highest" }), "v1.2.5");
  assert.equal(selectVersion(tags, ["^1.0.0"], { strategy: "mvs" }), "v1.0.0");
  assert.equal(selectVersion(tags, [">=1.1.0", "^1.0.0"], { strategy: "mvs" }), "v1.1.0");
  assert.equal(selectVersion(tags, ["^1.0.0"], { strategy: "highest", preferVersion: "v1.1.0" }), "v1.1.0");
  assert.equal(selectVersion(tags, ["^1.0.0", "^2.0.0"]), null);
});

test("classifyUpgrade and constraintForLevel classify SemVer upgrade scopes accurately", () => {
  assert.equal(classifyUpgrade("1.2.3", "1.2.3"), "up-to-date");
  assert.equal(classifyUpgrade("1.2.3", "1.2.4"), "patch");
  assert.equal(classifyUpgrade("1.2.3", "1.3.0"), "minor");
  assert.equal(classifyUpgrade("1.2.3", "2.0.0"), "major");
  assert.equal(classifyUpgrade("1.2.3", "1.3.0-rc.1"), "prerelease");
  assert.equal(classifyUpgrade("1.2.3", "1.2.0"), "downgrade");
  assert.equal(classifyUpgrade("bad", "1.2.0"), "unknown");

  assert.equal(constraintForLevel("1.2.3", "patch"), "~1.2.3");
  assert.equal(constraintForLevel("1.2.3", "minor"), "^1.2.3");
  assert.equal(constraintForLevel("1.2.3", "major"), "*");
  assert.equal(constraintForLevel("1.2.3", "latest"), "*");
  assert.equal(constraintForLevel("bad", "patch"), "*");
});
