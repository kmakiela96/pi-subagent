import test from "node:test";
import assert from "node:assert/strict";
import { importSrc, ESCAPE_HATCHES } from "../support/src.mjs";

const m = await importSrc(ESCAPE_HATCHES);
const { classifyTool, findEscapeHatches, BUILTIN_TOOLS, BUILTIN_EXEC_CLASS, EXEC_HATCHES, classifiedToolNames } = m;

const restricted = { restricted: true, restrictedCapability: "write" };
const open = { restricted: false };

test("table covers all ten built-ins", () => {
	assert.deepEqual([...BUILTIN_TOOLS].sort(), ["bash", "codemode", "edit", "find", "grep", "ls", "powershell", "read", "tool_search", "write"]);
	const names = classifiedToolNames();
	for (const b of BUILTIN_TOOLS) assert.ok(names.has(b), b);
});

const label = (tool, ctx) => `${tool} under ${JSON.stringify(ctx)}`;

test("universal hatches: codemode and tool_search", () => {
	for (const tool of ["codemode", "tool_search"]) {
		for (const ctx of [restricted, { restricted: true }, { restricted: true, restrictedCapability: "read" }]) {
			const msg = label(tool, ctx);
			const c = classifyTool(tool, ctx);
			assert.equal(c.hatch, true, msg);
			assert.equal(c.kind, "universal", msg);
			assert.match(c.reason, new RegExp(tool), msg);
		}
		assert.equal(classifyTool(tool, open).hatch, false, label(tool, open));
	}
});

test("write-capable built-ins hatch only under write-capable restriction", () => {
	for (const [tool, ctx, hatch] of [
		["bash", restricted, true],
		["powershell", restricted, true],
		["bash", open, false],
		["edit", restricted, true],
		["edit", open, false],
		["edit", { restricted: true, restrictedCapability: "read" }, false],
		["edit", { restricted: true }, true],
		["read", restricted, false],
		["write", restricted, false],
	]) {
		assert.equal(classifyTool(tool, ctx).hatch, hatch, label(tool, ctx));
	}
});

test("not-a-hatch: ck_semantic and ck_hybrid", () => {
	const known = { "ck-pi-extension": ["ck_semantic", "ck_hybrid"] };
	for (const tool of ["ck_semantic", "ck_hybrid"]) {
		for (const ctx of [{ ...restricted, knownExtensionTools: known }, { restricted: true, restrictedCapability: "read", knownExtensionTools: known }]) {
			assert.equal(classifyTool(tool, ctx).hatch, false, label(tool, ctx));
		}
	}
});

test("ck_index is an unconditional hatch when restricted and not a hatch otherwise", () => {
	for (const ctx of [
		{ restricted: true },
		{ restricted: true, restrictedCapability: "write" },
		{ restricted: true, restrictedCapability: "read" },
	]) {
		const msg = label("ck_index", ctx);
		const c = classifyTool("ck_index", ctx);
		assert.equal(c.hatch, true, msg);
		assert.equal(c.kind, "index", msg);
	}
	assert.equal(classifyTool("ck_index", { restricted: false }).hatch, false, label("ck_index", { restricted: false }));
});

test("extension tools classified via knownExtensionTools are non-hatches", () => {
	for (const [name, tool, ctx, kind] of [
		["restricted fff_grep", "fff_grep", { ...restricted, knownExtensionTools: { "pi-fff": ["fff_grep"] } }, "extension"],
		["unrestricted fff_grep", "fff_grep", { restricted: false, knownExtensionTools: { x: ["fff_grep"] } }],
		["restricted fff_write", "fff_write", { ...restricted, knownExtensionTools: { x: ["fff_write"] } }],
	]) {
		const c = classifyTool(tool, ctx);
		assert.equal(c.hatch, false, name);
		if (kind) assert.equal(c.kind, kind, name);
		assert.ok(classifiedToolNames(ctx.knownExtensionTools).has(tool), name);
	}
});

test("unclassified tool is a hatch when restricted and diagnostic-only otherwise", () => {
	for (const [ctx, hatch, diagnosticOnly] of [
		[restricted, true, false],
		[open, false, true],
	]) {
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
