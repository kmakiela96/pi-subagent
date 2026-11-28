import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Value } from "typebox/value";
import { mkTmpDir } from "../support/helpers.mjs";
import { WRITE_TEMPLATE as TEMPLATE } from "../support/src.mjs";

const tpl = await import(TEMPLATE);

function fakePi() {
	const tools = [];
	return { tools, registerTool: (t) => tools.push(t) };
}

function setup(blockedPaths) {
	const cwd = mkTmpDir("rw-");
	fs.mkdirSync(path.join(cwd, "src"));
	fs.mkdirSync(path.join(cwd, "docs"));
	const pi = fakePi();
	const name = tpl.install(pi, { blockedPaths }, TEMPLATE);
	return { cwd, pi, name, tool: pi.tools[0] };
}

const run = (tool, cwd, p, content = "x") => tool.execute("id", { path: p, content }, undefined, undefined, { cwd });

test("install registers 'write' and returns its name", () => {
	const { pi, name } = setup(["src/**"]);
	assert.equal(name, "write");
	assert.equal(pi.tools.length, 1);
	assert.equal(pi.tools[0].name, "write");
});

test("blocked path refused with path and pattern, no file created", async () => {
	const { cwd, tool } = setup(["src/**"]);
	await assert.rejects(run(tool, cwd, "src/foo.ts"), (e) => e.message.includes("src/foo.ts") && e.message.includes("src/**"));
	assert.equal(fs.existsSync(path.join(cwd, "src/foo.ts")), false);
});

test("allowed path written", async () => {
	const { cwd, tool } = setup(["src/**"]);
	await run(tool, cwd, "docs/foo.md", "hello");
	assert.equal(fs.readFileSync(path.join(cwd, "docs/foo.md"), "utf8"), "hello");
});

test("'..' traversal into blocked dir refused", async () => {
	const { cwd, tool } = setup(["src/**"]);
	await assert.rejects(run(tool, cwd, "docs/../src/a.ts"), /refused/);
	assert.equal(fs.existsSync(path.join(cwd, "src/a.ts")), false);
});

test("symlink into blocked dir refused", async () => {
	const { cwd, tool } = setup(["src/**"]);
	fs.symlinkSync(path.join(cwd, "src"), path.join(cwd, "docs/link"));
	await assert.rejects(run(tool, cwd, "docs/link/b.ts"), /refused/);
	assert.equal(fs.existsSync(path.join(cwd, "src/b.ts")), false);
});

test("absolute path to blocked file refused", async () => {
	const { cwd, tool } = setup(["src/**"]);
	await assert.rejects(run(tool, cwd, path.join(cwd, "src/c.ts")), /refused/);
	assert.equal(fs.existsSync(path.join(cwd, "src/c.ts")), false);
});

test("nonexistent nested blocked dir refused", async () => {
	const { cwd, tool } = setup(["src/**"]);
	await assert.rejects(run(tool, cwd, "src/new/deep/d.ts"), /refused/);
	assert.equal(fs.existsSync(path.join(cwd, "src/new")), false);
});

test("invalid cfg throws at install and registers nothing", () => {
	for (const cfg of [{}, { blockedPaths: "src/**" }, { blockedPaths: [1] }, { blockedPaths: [], extra: 1 }, null, undefined]) {
		const pi = fakePi();
		assert.throws(() => tpl.install(pi, cfg, TEMPLATE), /Invalid write template config/);
		assert.equal(pi.tools.length, 0);
	}
});

test("empty blockedPaths is valid and blocks nothing", async () => {
	const { cwd, tool } = setup([]);
	await run(tool, cwd, "src/e.ts", "ok");
	assert.equal(fs.readFileSync(path.join(cwd, "src/e.ts"), "utf8"), "ok");
});

test("odd glob patterns rejected at install, registering nothing", () => {
	const bad = ["", "  ", "/etc/**", "C:/x/**", "../x", "a/../b", "src/{a,b}", "src/[ab]", "src\\x", "!src/**"];
	for (const p of bad) {
		const pi = fakePi();
		assert.throws(() => tpl.install(pi, { blockedPaths: ["ok/**", p] }, TEMPLATE), /Invalid write template config.*blockedPaths pattern/, JSON.stringify(p));
		assert.equal(pi.tools.length, 0);
	}
	const pi = fakePi();
	assert.throws(() => tpl.install(pi, { blockedPaths: ["a/../b"] }, TEMPLATE), /"a\/\.\.\/b"/);
	assert.ok(!Value.Check(tpl.configSchema, { blockedPaths: ["/abs"] }));
	assert.ok(Value.Check(tpl.configSchema, { blockedPaths: ["src/**", "*.env"] }));
});

test("'@' prefix refused", async () => {
	const { cwd, tool } = setup(["src/**"]);
	await assert.rejects(run(tool, cwd, "@src/at.ts"), /refused/);
	assert.equal(fs.existsSync(path.join(cwd, "src/at.ts")), false);
});

test("'~' expansion is checked against the expanded path", async () => {
	const cwd = mkTmpDir("rw-home-");
	const rel = path.relative(os.homedir(), path.join(cwd, "src"));
	if (rel.startsWith("..")) return;
	fs.mkdirSync(path.join(cwd, "src"));
	const pi = fakePi();
	tpl.install(pi, { blockedPaths: ["src/**"] }, TEMPLATE);
	assert.equal(tpl.resolveWriteTarget("~/x", cwd), path.join(os.homedir(), "x"));
	await assert.rejects(run(pi.tools[0], cwd, `~/${rel}/t.ts`), /refused/);
});

test("file:// URL refused", async () => {
	const { cwd, tool } = setup(["src/**"]);
	await assert.rejects(run(tool, cwd, `file://${path.join(cwd, "src/u.ts")}`), /refused/);
	assert.equal(fs.existsSync(path.join(cwd, "src/u.ts")), false);
});

test("case variants refused (SRC/b.ts, Src/a.ts, existing file with other case)", async () => {
	const { cwd, tool } = setup(["src/**"]);
	await assert.rejects(run(tool, cwd, "SRC/b.ts"), /refused/);
	await assert.rejects(run(tool, cwd, "Src/a.ts"), /refused/);
	fs.writeFileSync(path.join(cwd, "src/Exist.ts"), "orig");
	await assert.rejects(run(tool, cwd, "src/EXIST.ts"), /refused/);
	await assert.rejects(run(tool, cwd, "SRC/exist.ts"), /refused/);
	assert.equal(fs.readFileSync(path.join(cwd, "src/Exist.ts"), "utf8"), "orig");
	assert.equal(fs.existsSync(path.join(cwd, "SRC/b.ts")) && !fs.existsSync(path.join(cwd, "src/b.ts")), false);
});

test("non-breaking-space variants are checked as normalised", async () => {
	const cwd = mkTmpDir("rw-nbsp-");
	fs.mkdirSync(path.join(cwd, "my dir"));
	const pi = fakePi();
	tpl.install(pi, { blockedPaths: ["my dir/**"] }, TEMPLATE);
	await assert.rejects(run(pi.tools[0], cwd, "my\u00A0dir/f.ts"), /refused/);
	await assert.rejects(run(pi.tools[0], cwd, "my\u202Fdir/f.ts"), /refused/);
	assert.equal(fs.readdirSync(path.join(cwd, "my dir")).length, 0);
});

test("trailing slash on blocked dir refused", async () => {
	const { cwd, tool } = setup(["src/**"]);
	await assert.rejects(run(tool, cwd, "src/sub/"), /refused/);
	await assert.rejects(run(tool, cwd, "src/"));
	assert.deepEqual(fs.readdirSync(path.join(cwd, "src")), []);
});

test("symlinked parent dir to blocked dir refused (nested, nonexistent leaf)", async () => {
	const { cwd, tool } = setup(["src/**"]);
	fs.mkdirSync(path.join(cwd, "docs/inner"));
	fs.symlinkSync(path.join(cwd, "src"), path.join(cwd, "docs/inner/lnk"));
	await assert.rejects(run(tool, cwd, "docs/inner/lnk/new/z.ts"), /refused/);
	assert.equal(fs.existsSync(path.join(cwd, "src/new")), false);
});

test("description lists blocked patterns", () => {
	const { tool } = setup(["src/**", "*.env"]);
	assert.ok(tool.description.includes('"src/**"') && tool.description.includes('"*.env"'));
});

const PI_ROOT = path.dirname(path.dirname(new URL(import.meta.resolve("@earendil-works/pi-coding-agent")).pathname));

test("drift: resolveWriteTarget matches pi's resolveToCwd", async () => {
	const piUtils = await import(path.join(PI_ROOT, "dist/core/tools/path-utils.js"));
	const cwd = mkTmpDir("rw-drift-");
	const inputs = [
		"a.ts", "./a.ts", "@a.ts", "@/abs/x", "@@a", "~", "~/x", "~x", "~/", "file:///tmp/x%20y", "file://" + cwd + "/q",
		"a\u00A0b", "a\u202Fb", "a\u3000b", "\u00A0x", "@\u00A0x", "/abs/y", "dir/", "../up", "a/../b", "", ".", "C:\\x", "/c/foo", "/mnt/c/x",
	];
	for (const i of inputs) {
		assert.equal(tpl.resolveWriteTarget(i, cwd), piUtils.resolveToCwd(i, cwd), JSON.stringify(i));
	}
});

test("findBlockingPattern: pattern naming an existing symlink blocks via the lexical path", () => {
	const cwd = mkTmpDir("rw-lex-");
	fs.mkdirSync(path.join(cwd, "real"));
	fs.symlinkSync(path.join(cwd, "real"), path.join(cwd, "lnk"));
	assert.equal(tpl.findBlockingPattern(cwd, "lnk/a", ["lnk/**"]), "lnk/**");
	assert.equal(tpl.findBlockingPattern(cwd, "LNK/sub/b.txt", ["lnk/**"]), "lnk/**");
	assert.equal(tpl.findBlockingPattern(cwd, "real/a", ["real/**"]), "real/**");
	assert.equal(tpl.findBlockingPattern(cwd, "lnk/a", ["real/**"]), "real/**");
	assert.equal(tpl.findBlockingPattern(cwd, "other/a", ["lnk/**"]), undefined);
	assert.equal(tpl.findBlockingPattern(cwd, "real/a", ["lnk/**"]), undefined);
});

test("findBlockingPattern: symlink to a dir outside cwd is blocked by its in-cwd name", () => {
	const cwd = mkTmpDir("rw-out-");
	const outside = mkTmpDir("rw-outside-");
	fs.symlinkSync(outside, path.join(cwd, "out"));
	assert.equal(tpl.findBlockingPattern(cwd, "out/x.txt", ["out/**"]), "out/**");
	assert.equal(tpl.findBlockingPattern(cwd, path.join(outside, "x.txt"), ["out/**"]), undefined);
	assert.equal(tpl.findBlockingPattern(cwd, "sub/../.env", [".env"]), ".env");
});

test("restricted write through an existing symlink named by the pattern is refused", async () => {
	const { cwd, tool } = setup(["lnk/**"]);
	fs.mkdirSync(path.join(cwd, "real"));
	fs.symlinkSync(path.join(cwd, "real"), path.join(cwd, "lnk"));
	await assert.rejects(run(tool, cwd, "lnk/x.txt"), /refused/);
	assert.equal(fs.existsSync(path.join(cwd, "real/x.txt")), false);
});

test("patterns that normalise to nothing or contain '.' / empty segments are rejected at install and by the schema", () => {
	for (const p of ["./", ".", "././", " .", "src/./x", "src/.", "src//x", ".//"]) {
		const pi = fakePi();
		assert.throws(() => tpl.install(pi, { blockedPaths: ["ok/**", p] }, TEMPLATE), /Invalid write template config.*blockedPaths pattern/, JSON.stringify(p));
		assert.equal(pi.tools.length, 0);
		assert.ok(!Value.Check(tpl.configSchema, { blockedPaths: [p] }), JSON.stringify(p));
		assert.ok(tpl.invalidPatternReason(p), JSON.stringify(p));
	}
	assert.match(tpl.invalidPatternReason("./"), /empty/);
	assert.match(tpl.invalidPatternReason("src/./x"), /'\.' segment/);
	assert.match(tpl.invalidPatternReason("src//x"), /empty path segment/);
	for (const p of ["./src/**", "././src/**", "src/", "a/b///", ".env", "./.env", ".github/**"]) {
		assert.equal(tpl.invalidPatternReason(p), undefined, JSON.stringify(p));
		assert.ok(Value.Check(tpl.configSchema, { blockedPaths: [p] }), JSON.stringify(p));
	}
});

test("NFC and NFD spellings of the same name block each other in both directions", async () => {
	const nfc = "caf\u00e9";
	const nfd = "cafe\u0301";
	for (const [pattern, target] of [[`${nfc}/**`, `${nfd}/a.txt`], [`${nfd}/**`, `${nfc}/a.txt`], [nfc, nfd], [nfd, nfc]]) {
		const { cwd, tool } = setup([pattern]);
		assert.equal(tpl.findBlockingPattern(cwd, target, [pattern]), pattern, JSON.stringify([pattern, target]));
		await assert.rejects(run(tool, cwd, target), /refused/);
	}
});
