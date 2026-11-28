import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { mkTmpDir, cleanup } from "../support/helpers.mjs";
import { importSrc } from "../support/src.mjs";

const { globToRegExp, normalizePath, realpath, containmentRoot, isWithin } = await importSrc("shared/paths.ts");

test("paths: isWithin accepts the root and its children, rejects prefix siblings", () => {
	assert.equal(isWithin("/a/b", "/a/b"), true);
	assert.equal(isWithin("/a/b", "/a/b/c/d"), true);
	assert.equal(isWithin("/a/b", "/a/bc"), false);
	assert.equal(isWithin("/a/b", "/a"), false);
	assert.equal(isWithin("/a/b/", "/a/b/c"), true);
	assert.equal(isWithin("/a/b", "/A/B/c"), false);
});

test("paths: isWithin normalizes its arguments so .. segments cannot escape", () => {
	assert.equal(isWithin("/a/b", "/a/b/../c"), false);
	assert.equal(isWithin("/a/b/../b", "/a/b/c"), true);
	assert.equal(isWithin("/a/b", "/a/bc"), false);
	assert.equal(isWithin("/a/b", "/a/b/..foo"), true);
	assert.equal(isWithin("/", "/x/y"), true);
	assert.equal(isWithin("/", "/"), true);
	assert.equal(isWithin("/a/b/", "/a/b"), true);
	assert.equal(isWithin("/a/b/", "/a/bc"), false);
	assert.equal(isWithin("/a/b", "/a/b"), true);
});

test("paths: realpath resolves .. traversal so it cannot pass isWithin", () => {
	const root = realpath(mkTmpDir("paths-"));
	try {
		fs.mkdirSync(path.join(root, "in"));
		const escaped = realpath(path.join(root, "in", "..", ".."));
		assert.equal(isWithin(root, escaped), false);
		assert.equal(isWithin(root, realpath(path.join(root, "in", "..", "in"))), true);
	} finally {
		cleanup(root);
	}
});

test("paths: realpath follows symlinks so a link escaping the root is outside", () => {
	const root = realpath(mkTmpDir("paths-root-"));
	const outside = realpath(mkTmpDir("paths-out-"));
	try {
		fs.symlinkSync(outside, path.join(root, "link"));
		const resolved = realpath(path.join(root, "link"));
		assert.equal(resolved, outside);
		assert.equal(isWithin(root, resolved), false);
	} finally {
		cleanup(root, outside);
	}
});

test("paths: realpath of a nonexistent path falls back to an absolute resolved path", () => {
	assert.equal(realpath("/nonexistent-xyz/a/../b"), "/nonexistent-xyz/b");
	assert.equal(realpath("rel-nope"), path.resolve("rel-nope"));
});

test("paths: normalizePath strips ./ prefixes, trailing slashes, whitespace and backslashes", () => {
	assert.equal(normalizePath("  ./././a/b///  "), "a/b");
	assert.equal(normalizePath("a\\b\\c"), "a/b/c");
	assert.equal(normalizePath("/"), "/");
	assert.equal(normalizePath("/x/"), "/x");
});

test("paths: globToRegExp single star and ? stay within one segment", () => {
	const re = globToRegExp("src/*.ts");
	assert.equal(re.test("src/a.ts"), true);
	assert.equal(re.test("src/a/b.ts"), false);
	assert.equal(re.test("src/axts"), false);
	assert.equal(globToRegExp("a?c").test("abc"), true);
	assert.equal(globToRegExp("a?c").test("a/c"), false);
});

test("paths: globToRegExp ** semantics", () => {
	const any = globToRegExp("**/x.md");
	assert.equal(any.test("x.md"), true);
	assert.equal(any.test("a/b/x.md"), true);
	assert.equal(any.test("ax.md"), false);
	const under = globToRegExp("src/**");
	assert.equal(under.test("src/a/b/c"), true);
	assert.equal(under.test("src"), false);
	assert.equal(under.test("srcx/a"), false);
	const mid = globToRegExp("a/**/b");
	assert.equal(mid.test("a/b"), true);
	assert.equal(mid.test("a/x/y/b"), true);
});

test("paths: globToRegExp escapes regex metacharacters and anchors", () => {
	const re = globToRegExp("a+(b).[c]$");
	assert.equal(re.test("a+(b).[c]$"), true);
	assert.equal(re.test("aa(b)x[c]$"), false);
	assert.equal(globToRegExp("x").test("ax"), false);
});

test("paths: containmentRoot is the repo top-level inside git, else the cwd realpath", () => {
	const plain = mkTmpDir("paths-plain-");
	const repo = mkTmpDir("paths-repo-");
	try {
		assert.equal(containmentRoot(plain), fs.realpathSync.native(plain));
		execFileSync("git", ["init", "-q"], { cwd: repo });
		const sub = path.join(repo, "a", "b");
		fs.mkdirSync(sub, { recursive: true });
		assert.equal(containmentRoot(sub), fs.realpathSync.native(repo));
	} finally {
		cleanup(plain, repo);
	}
});
