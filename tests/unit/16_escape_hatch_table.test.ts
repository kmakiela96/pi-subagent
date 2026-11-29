import test from "node:test";
import assert from "node:assert/strict";
import {
	classifyTool,
	findEscapeHatches,
	BUILTIN_TOOLS,
	BUILTIN_EXEC_CLASS,
	EXEC_HATCHES,
	classifiedToolNames,
	type ClassifyContext,
} from "../../extensions/subagent/policy/escape-hatches.ts";

const EXPECTED_BUILTINS = ["bash", "codemode", "edit", "find", "grep", "ls", "powershell", "read", "tool_search", "write"] as const;
type BuiltinName = (typeof EXPECTED_BUILTINS)[number];

const EXPECTED_EXEC_CLASS = {
	bash: "exec-hatch",
	codemode: "exec-hatch",
	edit: "no-exec",
	find: "no-exec",
	grep: "no-exec",
	ls: "no-exec",
	powershell: "exec-hatch",
	read: "no-exec",
	tool_search: "exec-hatch",
	write: "no-exec",
} as const satisfies Record<BuiltinName, "exec-hatch" | "no-exec">;

const restricted = { restricted: true, restrictedCapability: "write" } as const satisfies ClassifyContext;
const open = { restricted: false } as const satisfies ClassifyContext;

test("table covers all ten built-ins", () => {
	assert.deepEqual([...BUILTIN_TOOLS].sort(), EXPECTED_BUILTINS);
	assert.deepEqual(BUILTIN_EXEC_CLASS, EXPECTED_EXEC_CLASS);
	const names = classifiedToolNames();
	for (const b of BUILTIN_TOOLS) assert.ok(names.has(b), b);
});

const label = (tool: string, ctx: ClassifyContext): string => `${tool} under ${JSON.stringify(ctx)}`;

test("universal hatches: codemode and tool_search", () => {
	const tools = ["codemode", "tool_search"] as const satisfies readonly BuiltinName[];
	const ctxs = [restricted, { restricted: true }, { restricted: true, restrictedCapability: "read" }] as const satisfies readonly ClassifyContext[];
	for (const tool of tools) {
		for (const ctx of ctxs) {
			const msg = label(tool, ctx);
			const c = classifyTool(tool, ctx);
			assert.equal(c.hatch, true, msg);
			assert.equal(c.kind, "universal", msg);
			assert.match(c.reason, new RegExp(tool), msg);
		}
		assert.equal(classifyTool(tool, open).hatch, false, label(tool, open));
	}
});

type HatchCase = readonly [tool: string, ctx: ClassifyContext, hatch: boolean];

test("write-capable built-ins hatch only under write-capable restriction", () => {
	const cases = [
		["bash", restricted, true],
		["powershell", restricted, true],
		["bash", open, false],
		["edit", restricted, true],
		["edit", open, false],
		["edit", { restricted: true, restrictedCapability: "read" }, false],
		["edit", { restricted: true }, true],
		["read", restricted, false],
		["write", restricted, false],
	] as const satisfies readonly HatchCase[];
	for (const [tool, ctx, hatch] of cases) {
		assert.equal(classifyTool(tool, ctx).hatch, hatch, label(tool, ctx));
	}
});

test("not-a-hatch: ck_semantic and ck_hybrid", () => {
	const known = { "ck-pi-extension": ["ck_semantic", "ck_hybrid"] } as const;
	const ctxs = [
		{ ...restricted, knownExtensionTools: known },
		{ restricted: true, restrictedCapability: "read", knownExtensionTools: known },
	] as const satisfies readonly ClassifyContext[];
	for (const tool of ["ck_semantic", "ck_hybrid"]) {
		for (const ctx of ctxs) {
			assert.equal(classifyTool(tool, ctx).hatch, false, label(tool, ctx));
		}
	}
});

test("ck_index is an unconditional hatch when restricted and not a hatch otherwise", () => {
	const ctxs = [
		{ restricted: true },
		{ restricted: true, restrictedCapability: "write" },
		{ restricted: true, restrictedCapability: "read" },
	] as const satisfies readonly ClassifyContext[];
	for (const ctx of ctxs) {
		const msg = label("ck_index", ctx);
		const c = classifyTool("ck_index", ctx);
		assert.equal(c.hatch, true, msg);
		assert.equal(c.kind, "index", msg);
	}
	assert.equal(classifyTool("ck_index", { restricted: false }).hatch, false, label("ck_index", { restricted: false }));
});

interface ExtensionCase {
	readonly name: string;
	readonly tool: string;
	readonly ctx: ClassifyContext;
	readonly kind?: "extension";
}

test("extension tools classified via knownExtensionTools are non-hatches", () => {
	const cases = [
		{ name: "restricted fff_grep", tool: "fff_grep", ctx: { ...restricted, knownExtensionTools: { "pi-fff": ["fff_grep"] } }, kind: "extension" },
		{ name: "unrestricted fff_grep", tool: "fff_grep", ctx: { restricted: false, knownExtensionTools: { x: ["fff_grep"] } } },
		{ name: "restricted fff_write", tool: "fff_write", ctx: { ...restricted, knownExtensionTools: { x: ["fff_write"] } } },
	] as const satisfies readonly ExtensionCase[];
	for (const { name, tool, ctx, ...rest } of cases) {
		const c = classifyTool(tool, ctx);
		assert.equal(c.hatch, false, name);
		if ("kind" in rest) assert.equal(c.kind, rest.kind, name);
		assert.ok(classifiedToolNames(ctx.knownExtensionTools).has(tool), name);
	}
});

test("unclassified tool is a hatch when restricted and diagnostic-only otherwise", () => {
	const cases = [
		[restricted, true, false],
		[open, false, true],
	] as const satisfies readonly (readonly [ClassifyContext, boolean, boolean])[];
	for (const [ctx, hatch, diagnosticOnly] of cases) {
		const msg = label("mystery", ctx);
		const c = classifyTool("mystery", ctx);
		assert.equal(c.hatch, hatch, msg);
		assert.equal(c.diagnosticOnly, diagnosticOnly, msg);
	}
});

test("findEscapeHatches lists only hatches", () => {
	const r = findEscapeHatches(["write", "read", "bash", "ck_index", "mystery"], restricted);
	assert.deepEqual(r.map((c) => c.tool), ["bash", "ck_index", "mystery"]);
});

test("unclassified reason names both ways forward", () => {
	const r = classifyTool("mystery", restricted).reason;
	assert.match(r, /remove the tool/);
	assert.match(r, /knownExtensionTools/);
});

test("exec capability: hatches are exactly bash, powershell, codemode, tool_search, and the class map, EXEC_HATCHES and classifyTool agree", () => {
	assert.deepEqual([...EXEC_HATCHES].sort(), ["bash", "codemode", "powershell", "tool_search"]);
	for (const b of BUILTIN_TOOLS) {
		assert.equal(BUILTIN_EXEC_CLASS[b] === "exec-hatch", EXEC_HATCHES.includes(b), b);
		assert.equal(classifyTool(b, { restricted: true }).capability === "exec", EXEC_HATCHES.includes(b), b);
	}
});
