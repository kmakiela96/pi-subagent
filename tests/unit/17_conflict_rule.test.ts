import test from "node:test";
import assert from "node:assert/strict";
import { checkConflicts, type ConflictResult, type TemplateToolInfo } from "../../extensions/subagent/policy/conflict-rule.ts";
import { at } from "../support/at.ts";

type TemplateTools = Readonly<Record<string, TemplateToolInfo>>;
type ConflictExtra = { readonly cliTools?: readonly string[]; readonly knownExtensionTools?: Readonly<Record<string, readonly string[]>> };

const W = { write: { capability: "write", valid: true } } as const satisfies TemplateTools;
const run = (tools: readonly string[], templateTools: TemplateTools = W, extra: ConflictExtra = {}): ConflictResult =>
	checkConflicts({ tools, templateTools, ...extra });
const pairs = (r: ConflictResult): [string, string][] => r.conflicts.map((c) => [c.restrictedTool, c.conflictingTool]);

test("restricted write + edit conflicts (run H2)", () => {
	const r = run(["write", "edit"]);
	assert.equal(r.valid, false);
	assert.equal(at(r.conflicts, 0).conflictingTool, "edit");
});

test("template-backed valid bash is exempt, alone or beside a restricted tool", () => {
	const r = run(["write", "bash"], { ...W, bash: { valid: true } });
	assert.equal(r.valid, true);
	assert.deepEqual(r.conflicts, []);
	const alone = run(["bash"], { bash: { valid: true } });
	assert.equal(alone.valid, true);
	assert.deepEqual(alone.conflicts, []);
});

test("template-backed bash with invalid config is rejected", () => {
	const r = run(["write", "bash"], { ...W, bash: { valid: false } });
	assert.equal(r.valid, false);
	assert.equal(at(r.conflicts, 0).conflictingTool, "bash");
	assert.equal(at(r.conflicts, 0).invalidTemplate, true);
});

test("read-only agent with no template never conflicts", () => {
	const r = run(["read", "grep", "bash", "edit", "ck_index", "mystery"], {});
	assert.equal(r.valid, true);
	assert.deepEqual(r.conflicts, []);
	assert.deepEqual(r.diagnostics.map((d) => d.tool), ["mystery"]);
});

test("restricted agent with ck_index conflicts regardless of capability", () => {
	const cases = [
		["write capability", W],
		["read capability", { write: { capability: "read", valid: true } }],
	] as const satisfies readonly (readonly [string, TemplateTools])[];
	for (const [name, templateTools] of cases) {
		const r = run(["write", "ck_index"], templateTools);
		assert.equal(r.valid, false, name);
		assert.deepEqual(pairs(r), [["write", "ck_index"]], name);
	}
});

test("unrestricted agent with ck_index is valid", () => {
	const r = run(["read", "ck_index", "ck_semantic", "ck_hybrid"], {}, { knownExtensionTools: { "ck-pi-extension": ["ck_semantic", "ck_hybrid"] } });
	assert.equal(r.valid, true);
	assert.deepEqual(r.diagnostics, []);
});

test("with injected knownExtensionTools, ck_semantic and ck_hybrid do not conflict with a restriction (relies on the injection)", () => {
	const r = run(["write", "ck_semantic", "ck_hybrid", "read"], W, { knownExtensionTools: { "ck-pi-extension": ["ck_semantic", "ck_hybrid"] } });
	assert.equal(r.valid, true);
});

test("without injected knownExtensionTools, ck_semantic is unclassified beside a restriction", () => {
	const r = run(["write", "ck_semantic"], W);
	assert.equal(r.valid, false);
	assert.equal(at(r.conflicts, 0).kind, "unclassified");
});

test("knownExtensionTools listing edit/bash/ck_index under an extension does not unclassify them: still hatches", () => {
	const known = { someext: ["edit", "bash", "ck_index"] };
	for (const hatch of ["edit", "bash", "ck_index"]) {
		const r = run(["write", hatch], W, { knownExtensionTools: known });
		assert.equal(r.valid, false, hatch);
		assert.deepEqual(pairs(r), [["write", hatch]], hatch);
		assert.notEqual(at(r.conflicts, 0).kind, "extension", hatch);
	}
});

test("ck_index that is itself template-backed and valid is not a conflict", () => {
	const r = run(["write", "ck_index"], { ...W, ck_index: { capability: "write", valid: true } });
	assert.equal(r.valid, true);
});

test("unclassified tool conflict points to knownExtensionTools", () => {
	const r = run(["write", "mystery"]);
	assert.equal(r.valid, false);
	assert.equal(at(r.conflicts, 0).kind, "unclassified");
	const m = at(r.conflicts, 0).message;
	assert.match(m, /mystery/);
	assert.match(m, /knownExtensionTools/);
	assert.doesNotMatch(m, /config\.json/);
});

test("known extension tool is not a conflict", () => {
	const r = run(["write", "web_search"], W, { knownExtensionTools: { x: ["web_search"] } });
	assert.equal(r.valid, true);
});

test("duplicate tools yield no duplicate conflicts", () => {
	const r = run(["write", "bash", "bash", "write"]);
	assert.equal(r.conflicts.length, 1);
});

test("empty tools is valid", () => {
	const r = run([]);
	assert.equal(r.valid, true);
	assert.deepEqual(r.conflicts, []);
});

test("conflict ordering: restricted tool order then tools order", () => {
	const tt = {
		write: { capability: "write", valid: true },
		other: { capability: "write", valid: true },
	} as const satisfies TemplateTools;
	const r = run(["other", "bash", "write", "edit"], tt);
	assert.deepEqual(
		pairs(r),
		[["other", "bash"], ["other", "edit"], ["write", "bash"], ["write", "edit"]],
	);
});

test("restricted write + escape-hatch tools conflict (run G for bash)", () => {
	for (const hatch of ["bash", "powershell", "codemode", "tool_search"]) {
		const r = run(["write", hatch, "read"]);
		assert.equal(r.valid, false, hatch);
		assert.equal(r.conflicts.length, 1, hatch);
		assert.equal(at(r.conflicts, 0).restrictedTool, "write", hatch);
		assert.equal(at(r.conflicts, 0).conflictingTool, hatch, hatch);
	}
});

test("P3 (g): CLI tool with an exec hatch is invalid, naming both tools and both ways forward", () => {
	for (const templateTools of [{}, W]) {
		const r = run(["jira", "bash"], templateTools, { cliTools: ["jira"] });
		const c = r.conflicts.filter((x) => x.restrictedTool === "jira");
		assert.equal(r.valid, false);
		assert.equal(c.length, 1);
		assert.equal(at(c, 0).conflictingTool, "bash");
		assert.match(at(c, 0).message, /"jira"/);
		assert.match(at(c, 0).message, /"bash"/);
		assert.match(at(c, 0).message, /drop "jira".*drop "/);
	}
});

test("P3 (g): every exec hatch conflicts with a CLI tool", () => {
	for (const hatch of ["bash", "powershell", "codemode", "tool_search"]) {
		const r = run(["jira", hatch], {}, { cliTools: ["jira"] });
		assert.deepEqual(pairs(r), [["jira", hatch]], hatch);
	}
});

test("P3 (g): case and whitespace variants of bash are unclassified and rejected", () => {
	for (const v of ["Bash", " bash", "bash "]) {
		const r = run(["jira", v], {}, { cliTools: ["jira"] });
		assert.equal(r.valid, false, v);
		assert.equal(at(r.conflicts, 0).kind, "unclassified", v);
	}
});

test("P3 (g): template-backed bash with a CLI tool is still rejected", () => {
	const r = run(["jira", "bash"], { bash: { capability: "write", valid: true } }, { cliTools: ["jira"] });
	assert.equal(r.valid, false);
	assert.deepEqual(pairs(r), [["jira", "bash"]]);
});

test("P3 (g): an extension shell listed in knownExtensionTools passes the structural rule", () => {
	const r = run(["jira", "my_shell"], {}, { cliTools: ["jira"], knownExtensionTools: { x: ["my_shell"] } });
	assert.equal(r.valid, true);
});

test("P3 (g): a tool literally named cli is unclassifiable next to a CLI tool", () => {
	const r = run(["jira", "cli"], {}, { cliTools: ["jira"] });
	assert.equal(r.valid, false);
	assert.equal(at(r.conflicts, 0).conflictingTool, "cli");
	assert.equal(at(r.conflicts, 0).kind, "unclassified");
});

test("P3 (g): cliTools entries that are built-ins, hatches or template names are rejected", () => {
	const cases = [
		["read", {}],
		["bash", {}],
		["ck_index", {}],
		["mytpl", { mytpl: { capability: "write", valid: true } }],
	] as const satisfies readonly (readonly [string, TemplateTools])[];
	for (const [name, templateTools] of cases) {
		const r = run([name], templateTools, { cliTools: [name] });
		assert.equal(r.valid, false, name);
		assert.equal(at(r.conflicts, 0).conflictingTool, name, name);
	}
});

test("P3 (g): open-agent diagnostics are kept for CLI agents", () => {
	const r = run(["jira", "mystery"], {}, { cliTools: ["jira"] });
	assert.deepEqual(r.diagnostics.map((d) => d.tool), ["mystery"]);
});

test("P3 (g): CLI tool plus unclassifiable tool is invalid; known extension tool is fine", () => {
	const r = run(["jira", "mystery"], {}, { cliTools: ["jira"] });
	assert.equal(r.valid, false);
	assert.equal(at(r.conflicts, 0).kind, "unclassified");
	assert.match(at(r.conflicts, 0).message, /knownExtensionTools/);
	assert.equal(run(["jira", "web_search"], {}, { cliTools: ["jira"], knownExtensionTools: { x: ["web_search"] } }).valid, true);
});

test("P3 (g): CLI tool alone, with read-only tools, or with ck_index is valid", () => {
	assert.deepEqual(run(["jira"], {}, { cliTools: ["jira"] }).conflicts, []);
	assert.equal(run(["jira", "read", "grep", "ck_index"], {}, { cliTools: ["jira"] }).valid, true);
});

test("P3 (g): CLI tool with restricted write and no hatch is valid; ck_index, edit, bash still follow the write rule", () => {
	const ok = run(["jira", "write", "read"], W, { cliTools: ["jira"] });
	assert.equal(ok.valid, true);
	assert.deepEqual(ok.conflicts, []);
	for (const t of ["ck_index", "edit"]) {
		const r = run(["jira", "write", t], W, { cliTools: ["jira"] });
		assert.deepEqual(pairs(r), [["write", t]], t);
	}
});

test("P3 (g): the shared cli template is never a restricted tool, overrides still are", () => {
	const cliT = { cli: { capability: "exec", valid: true } } as const satisfies TemplateTools;
	assert.equal(run(["jira", "ck_index"], cliT, { cliTools: ["jira"] }).valid, true);
	assert.equal(run(["cli", "ck_index"], cliT).valid, true);
	assert.equal(run(["jira", "cli"], cliT, { cliTools: ["jira"] }).valid, false);
	assert.equal(run(["write", "ck_index"], W, { cliTools: ["jira"] }).valid, false);
});
