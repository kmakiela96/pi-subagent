import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Value } from "typebox/value";
import {
	configSchema,
	findBlockingPattern,
	install,
	invalidPatternReason,
	resolveWriteTarget,
} from "../../extensions/subagent/tool-templates/templates/write.ts";
import { mkTmpDir, type AbsDir } from "../support/paths.ts";
import { WRITE_TEMPLATE as TEMPLATE } from "../support/src.ts";
import { asExtensionApi, asToolContext, makeFakeCtx, makeFakeExtensionApi, type FakeExtensionApi, type RegisteredTool } from "../support/unit-harness.ts";

function fakePi(): { readonly fake: FakeExtensionApi; readonly toolNames: () => string[]; readonly registrations: () => number } {
	const inner = makeFakeExtensionApi();
	let count = 0;
	const fake: FakeExtensionApi = {
		...inner,
		pi: {
			...inner.pi,
			registerTool: (def) => {
				count += 1;
				return inner.pi.registerTool(def);
			},
		},
	};
	return { fake, toolNames: () => Object.keys(fake.state.tools), registrations: () => count };
}

function toolOf(fake: FakeExtensionApi, name = "write"): RegisteredTool {
	const tool = fake.state.tools[name];
	assert.ok(tool, `tool "${name}" registered`);
	return tool;
}

function setup(blockedPaths: readonly string[]): { cwd: AbsDir; fake: FakeExtensionApi; name: string; tool: RegisteredTool; registrations: () => number } {
	const cwd = mkTmpDir("rw-");
	fs.mkdirSync(path.join(cwd, "src"));
	fs.mkdirSync(path.join(cwd, "docs"));
	const { fake, registrations } = fakePi();
	const name = install(asExtensionApi(fake.pi), { blockedPaths }, TEMPLATE);
	return { cwd, fake, name, tool: toolOf(fake), registrations };
}

const run = (tool: RegisteredTool, cwd: string, p: string, content = "x") =>
	tool.execute("id", { path: p, content }, undefined, undefined, asToolContext(makeFakeCtx({ cwd })));

function reasonOf(pattern: string): string {
	const reason = invalidPatternReason(pattern);
	assert.ok(reason, JSON.stringify(pattern));
	return reason;
}

const messageSatisfies =
	(check: (message: string) => boolean) =>
	(e: unknown): boolean => {
		assert.ok(e instanceof Error, "expected an Error");
		return check(e.message);
	};

const INVALID_CONFIGS: readonly unknown[] = [{}, { blockedPaths: "src/**" }, { blockedPaths: [1] }, { blockedPaths: [], extra: 1 }, null, undefined];

test("install registers 'write' and returns its name", () => {
	const { fake, name, registrations } = setup(["src/**"]);
	assert.equal(name, "write");
	assert.equal(registrations(), 1);
	assert.equal(toolOf(fake).name, "write");
});

test("blocked path refused with path and pattern, no file created", async () => {
	const { cwd, tool } = setup(["src/**"]);
	await assert.rejects(run(tool, cwd, "src/foo.ts"), messageSatisfies((m) => m.includes("src/foo.ts") && m.includes("src/**")));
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
	for (const cfg of INVALID_CONFIGS) {
		const { fake, toolNames } = fakePi();
		assert.throws(() => install(asExtensionApi(fake.pi), cfg, TEMPLATE), /Invalid write template config/);
		assert.equal(toolNames().length, 0);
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
		const { fake, toolNames } = fakePi();
		assert.throws(() => install(asExtensionApi(fake.pi), { blockedPaths: ["ok/**", p] }, TEMPLATE), /Invalid write template config.*blockedPaths pattern/, JSON.stringify(p));
		assert.equal(toolNames().length, 0);
	}
	const { fake } = fakePi();
	assert.throws(() => install(asExtensionApi(fake.pi), { blockedPaths: ["a/../b"] }, TEMPLATE), /"a\/\.\.\/b"/);
	assert.ok(!Value.Check(configSchema, { blockedPaths: ["/abs"] }));
	assert.ok(Value.Check(configSchema, { blockedPaths: ["src/**", "*.env"] }));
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
	const { fake } = fakePi();
	install(asExtensionApi(fake.pi), { blockedPaths: ["src/**"] }, TEMPLATE);
	assert.equal(resolveWriteTarget("~/x", cwd), path.join(os.homedir(), "x"));
	await assert.rejects(run(toolOf(fake), cwd, `~/${rel}/t.ts`), /refused/);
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
	const { fake } = fakePi();
	install(asExtensionApi(fake.pi), { blockedPaths: ["my dir/**"] }, TEMPLATE);
	const tool = toolOf(fake);
	await assert.rejects(run(tool, cwd, "my\u00A0dir/f.ts"), /refused/);
	await assert.rejects(run(tool, cwd, "my\u202Fdir/f.ts"), /refused/);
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

const PI_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))));

interface PiPathUtils {
	readonly resolveToCwd: (input: string, cwd: string) => string;
}

function parsePiPathUtils(mod: unknown): PiPathUtils {
	assert.ok(typeof mod === "object" && mod !== null, "pi path-utils module is an object");
	const fn: unknown = Reflect.get(mod, "resolveToCwd");
	assert.ok(typeof fn === "function", "pi path-utils exports resolveToCwd");
	return { resolveToCwd: (input, cwd) => String(fn(input, cwd)) };
}

test("drift: resolveWriteTarget matches pi's resolveToCwd", async () => {
	const piUtils = parsePiPathUtils(await import(path.join(PI_ROOT, "dist/core/tools/path-utils.js")));
	const cwd = mkTmpDir("rw-drift-");
	const inputs = [
		"a.ts", "./a.ts", "@a.ts", "@/abs/x", "@@a", "~", "~/x", "~x", "~/", "file:///tmp/x%20y", "file://" + cwd + "/q",
		"a\u00A0b", "a\u202Fb", "a\u3000b", "\u00A0x", "@\u00A0x", "/abs/y", "dir/", "../up", "a/../b", "", ".", "C:\\x", "/c/foo", "/mnt/c/x",
	];
	for (const i of inputs) {
		assert.equal(resolveWriteTarget(i, cwd), piUtils.resolveToCwd(i, cwd), JSON.stringify(i));
	}
});

test("findBlockingPattern: pattern naming an existing symlink blocks via the lexical path", () => {
	const cwd = mkTmpDir("rw-lex-");
	fs.mkdirSync(path.join(cwd, "real"));
	fs.symlinkSync(path.join(cwd, "real"), path.join(cwd, "lnk"));
	assert.equal(findBlockingPattern(cwd, "lnk/a", ["lnk/**"]), "lnk/**");
	assert.equal(findBlockingPattern(cwd, "LNK/sub/b.txt", ["lnk/**"]), "lnk/**");
	assert.equal(findBlockingPattern(cwd, "real/a", ["real/**"]), "real/**");
	assert.equal(findBlockingPattern(cwd, "lnk/a", ["real/**"]), "real/**");
	assert.equal(findBlockingPattern(cwd, "other/a", ["lnk/**"]), undefined);
	assert.equal(findBlockingPattern(cwd, "real/a", ["lnk/**"]), undefined);
});

test("findBlockingPattern: symlink to a dir outside cwd is blocked by its in-cwd name", () => {
	const cwd = mkTmpDir("rw-out-");
	const outside = mkTmpDir("rw-outside-");
	fs.symlinkSync(outside, path.join(cwd, "out"));
	assert.equal(findBlockingPattern(cwd, "out/x.txt", ["out/**"]), "out/**");
	assert.equal(findBlockingPattern(cwd, path.join(outside, "x.txt"), ["out/**"]), undefined);
	assert.equal(findBlockingPattern(cwd, "sub/../.env", [".env"]), ".env");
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
		const { fake, toolNames } = fakePi();
		assert.throws(() => install(asExtensionApi(fake.pi), { blockedPaths: ["ok/**", p] }, TEMPLATE), /Invalid write template config.*blockedPaths pattern/, JSON.stringify(p));
		assert.equal(toolNames().length, 0);
		assert.ok(!Value.Check(configSchema, { blockedPaths: [p] }), JSON.stringify(p));
		assert.ok(invalidPatternReason(p), JSON.stringify(p));
	}
	assert.match(reasonOf("./"), /empty/);
	assert.match(reasonOf("src/./x"), /'\.' segment/);
	assert.match(reasonOf("src//x"), /empty path segment/);
	for (const p of ["./src/**", "././src/**", "src/", "a/b///", ".env", "./.env", ".github/**"]) {
		assert.equal(invalidPatternReason(p), undefined, JSON.stringify(p));
		assert.ok(Value.Check(configSchema, { blockedPaths: [p] }), JSON.stringify(p));
	}
});

test("NFC and NFD spellings of the same name block each other in both directions", async () => {
	const nfc = "caf\u00e9";
	const nfd = "cafe\u0301";
	const pairs = [[`${nfc}/**`, `${nfd}/a.txt`], [`${nfd}/**`, `${nfc}/a.txt`], [nfc, nfd], [nfd, nfc]] as const satisfies readonly (readonly [string, string])[];
	for (const [pattern, target] of pairs) {
		const { cwd, tool } = setup([pattern]);
		assert.equal(findBlockingPattern(cwd, target, [pattern]), pattern, JSON.stringify([pattern, target]));
		await assert.rejects(run(tool, cwd, target), /refused/);
	}
});
