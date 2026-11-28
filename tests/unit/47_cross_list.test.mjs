import test from "node:test";
import assert from "node:assert/strict";
import { importSrc } from "../support/src.mjs";

const { checkCrossList, unattributedMessage } = await importSrc("policy/cross-list.ts");
const K = { "ck-pi-extension": ["ck_semantic", "ck_hybrid"], "pi-fff": ["grep", "find", "multi_grep"] };
const run = (o) => checkCrossList({ tools: [], extensions: [], templateTools: [], knownExtensionTools: K, ...o });

test("rule 1: template-backed tool is attributed template; claimed by a listed extension is a hard error", () => {
	const ok = run({ tools: ["write"], templateTools: ["write"] });
	assert.deepEqual(ok.errors, []);
	assert.deepEqual(ok.attributions.write, { kind: "template" });
	const bad = run({ tools: ["grep"], templateTools: ["grep"], extensions: ["pi-fff"] });
	assert.equal(bad.errors.length, 1);
	assert.match(bad.errors[0], /"grep" is template-backed/);
	assert.match(bad.errors[0], /"pi-fff"/);
	const unlisted = run({ tools: ["grep"], templateTools: ["grep"] });
	assert.deepEqual(unlisted.errors, []);
});

test("rule 2: built-in claimed by a listed extension is shadowed-builtin, not an error", () => {
	const r = run({ tools: ["grep", "read"], extensions: ["pi-fff"] });
	assert.deepEqual(r.errors, []);
	assert.deepEqual(r.attributions.grep, { kind: "shadowed-builtin", key: "pi-fff" });
	assert.deepEqual(r.attributions.read, { kind: "builtin" });
});

test("rule 3: built-in claimed only by unlisted extension is plain builtin", () => {
	const r = run({ tools: ["grep"], extensions: ["ck-pi-extension"] });
	assert.deepEqual(r.errors, []);
	assert.deepEqual(r.attributions.grep, { kind: "builtin" });
});

test("rule 4: listed claimant attributes; unlisted is a hard error with the spec text", () => {
	const ok = run({ tools: ["ck_semantic"], extensions: ["ck-pi-extension"] });
	assert.deepEqual(ok.errors, []);
	assert.deepEqual(ok.attributions.ck_semantic, { kind: "extension", key: "ck-pi-extension" });
	const bad = run({ tools: ["read", "ck_semantic"] });
	assert.equal(bad.errors.length, 1);
	assert.ok(bad.errors[0].startsWith(`"ck_semantic" is provided by extension "ck-pi-extension", which is not in this agent's extensions: list`), bad.errors[0]);
});

test("rule 4: multiple claimants are all named; one listed claimant suffices", () => {
	const k = { a: ["t"], b: ["t"] };
	const bad = checkCrossList({ tools: ["t"], extensions: [], templateTools: [], knownExtensionTools: k });
	assert.match(bad.errors[0], /"a", "b"/);
	const ok = checkCrossList({ tools: ["t"], extensions: ["b"], templateTools: [], knownExtensionTools: k });
	assert.deepEqual(ok.errors, []);
	assert.deepEqual(ok.attributions.t, { kind: "extension", key: "b" });
});

test("rule 5: unattributed is a diagnostic only without a template-backed tool", () => {
	const r = run({ tools: ["mystery"] });
	assert.deepEqual(r.attributions.mystery, { kind: "unattributed" });
	assert.equal(r.diagnostics.length, 1);
	assert.match(r.diagnostics[0].message, /not attributable to a built-in, template, or known extension/);
	const t = run({ tools: ["write", "mystery"], templateTools: ["write"] });
	assert.deepEqual(t.diagnostics, []);
	assert.deepEqual(t.errors, []);
});

test("extensions entries are compared exactly after trimming", () => {
	const r = run({ tools: ["ck_semantic"], extensions: [" ck-pi-extension "] });
	assert.deepEqual(r.errors, []);
	const c = run({ tools: ["ck_semantic"], extensions: ["CK-PI-EXTENSION"] });
	assert.equal(c.errors.length, 1);
});

test("two extensions claiming one built-in: the first claimant in knownExtensionTools order is attributed, whatever the extensions: order", () => {
	const k = { a: ["grep"], b: ["grep"] };
	for (const extensions of [["a", "b"], ["b", "a"]]) {
		const r = checkCrossList({ tools: ["grep"], extensions, templateTools: [], knownExtensionTools: k });
		assert.deepEqual(r.attributions.grep, { kind: "shadowed-builtin", key: "a" });
	}
});

test("unattributedMessage is the single source of the diagnostic text", () => {
	const r = run({ tools: ["mystery"] });
	assert.equal(r.diagnostics[0].message, unattributedMessage("mystery"));
});

test("CLI tool is attributed as its own kind, never unattributed or template", () => {
	const r = run({ tools: ["jira"], cliTools: ["jira"] });
	assert.deepEqual(r.errors, []);
	assert.deepEqual(r.diagnostics, []);
	assert.deepEqual(r.attributions.jira, { kind: "cli" });
});
