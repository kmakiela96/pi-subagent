import test from "node:test";
import assert from "node:assert/strict";
import { agentDefinition } from "../support/agents.ts";
import { at } from "../support/at.ts";
import type { FakeModelRef } from "../support/unit-harness.ts";
import { messageScript, messageEnd, makeDispatchEnv, dispatchOnce, modelOf, type DispatchEnv } from "../support/dispatch-harness.ts";

function setup(agents: Readonly<Record<string, string | null>>): DispatchEnv {
	const env = makeDispatchEnv("mo", { extensionsDir: true, capture: "cap.jsonl", script: messageScript({ chunks: [messageEnd()] }) });
	for (const [name, model] of Object.entries(agents)) agentDefinition(env.root, name, { tools: [], ...(model ? { model } : {}) });
	return env;
}

const AVAIL = [
	{ provider: "p", id: "declared" },
	{ provider: "p", id: "override" },
	{ provider: "p", id: "session" },
] as const satisfies readonly FakeModelRef[];

const headerOf = (text: string): string => {
	const header = text.split("\n").find((l) => l.startsWith("### task 1/"));
	assert.ok(header !== undefined, "task header present");
	return header;
};

test("override beats declared model and is shown in the header", async () => {
	const env = setup({ a: "p/declared" });
	const r = await dispatchOnce(env, { tasks: [{ agent: "a", task: "t", model: "p/override" }] }, { models: AVAIL });
	assert.equal(r.argvs.length, 1);
	assert.equal(modelOf(at(r.argvs, 0)), "p/override");
	const header = r.text.split("\n").find((l) => l.startsWith("### task 1/1"));
	assert.ok(header !== undefined);
	assert.match(header, /p\/override/);
	assert.doesNotMatch(header, /p\/declared/);
});

test("override works on the single-task alias", async () => {
	const env = setup({ a: "p/declared" });
	const r = await dispatchOnce(env, { agent: "a", task: "t", model: "p/override" }, { models: AVAIL });
	assert.equal(modelOf(at(r.argvs, 0)), "p/override");
});

test("unknown override fails only that task; sibling still runs", async () => {
	const env = setup({ a: "p/declared", b: null });
	const r = await dispatchOnce(env, { tasks: [{ agent: "a", task: "t", model: "p/nope" }, { agent: "b", task: "t" }] }, { models: AVAIL, model: { provider: "p", id: "session" } });
	assert.equal(r.argvs.length, 1);
	assert.equal(modelOf(at(r.argvs, 0)), "p/session");
	assert.match(r.text, /status: failed/);
	assert.match(r.text, /status: ok/);
	assert.match(r.text, /agent "a"/);
	assert.match(r.text, /"p\/nope"/);
	assert.match(r.text, /"p\/declared"/);
});

test("unknown declared model still fails the whole call", async () => {
	const env = setup({ a: "p/ghost", b: null });
	const r = await dispatchOnce(env, { tasks: [{ agent: "a", task: "t" }, { agent: "b", task: "t" }] }, { models: AVAIL });
	assert.equal(r.out.isError, true);
	assert.equal(r.argvs.length, 0);
	assert.match(r.text, /declares model "p\/ghost"/);
});

test("no override leaves spawn args unchanged and matches literal baseline", async () => {
	const env = setup({ a: "p/declared", b: null });
	const r = await dispatchOnce(env, { tasks: [{ agent: "a", task: "t" }, { agent: "b", task: "t" }] }, { models: AVAIL, model: { provider: "p", id: "session" } });
	const byModel = r.argvs.map(modelOf).sort();
	assert.deepEqual<readonly (string | null)[]>(byModel, ["p/declared", "p/session"]);
	for (const argv of r.argvs) assert.ok(!argv.includes("model:"));
	const norm = (argv: readonly string[]): string[] => argv.map((x) => (x.includes("prompt-") || x.includes("pi-subagent-") || x.startsWith("/") ? "<path>" : x));
	const a = r.argvs.find((v) => modelOf(v) === "p/declared");
	const b = r.argvs.find((v) => modelOf(v) === "p/session");
	assert.ok(a !== undefined && b !== undefined);
	assert.deepEqual(norm(a), norm(b).map((x, i) => (i > 0 && norm(b)[i - 1] === "--model" ? "p/declared" : x)));
	const i = a.indexOf("--model");
	assert.deepEqual<readonly string[]>(a.slice(i, i + 2), ["--model", "p/declared"]);
	assert.equal(a.filter((x) => x === "--model").length, 1);
	assert.equal(b.filter((x) => x === "--model").length, 1);
	const withUndefined = await dispatchOnce(setup({ a: "p/declared" }), { tasks: [{ agent: "a", task: "t", model: undefined }] }, { models: AVAIL });
	const plain = await dispatchOnce(setup({ a: "p/declared" }), { tasks: [{ agent: "a", task: "t" }] }, { models: AVAIL });
	const strip = (argv: readonly string[]): string[] => argv.filter((x) => !x.includes("prompt-") && !x.includes("pi-subagent-"));
	assert.deepEqual(strip(at(withUndefined.argvs, 0)), strip(at(plain.argvs, 0)));
});

test("unenumerable model list treats the override as known", async () => {
	const env = setup({ a: null });
	const r = await dispatchOnce(env, { tasks: [{ agent: "a", task: "t", model: "whatever/x" }] });
	assert.equal(modelOf(at(r.argvs, 0)), "whatever/x");
	assert.doesNotMatch(r.text, /status: failed/);
});

test("bare-id override is accepted like a bare declared model", async () => {
	const env = setup({ a: null });
	const r = await dispatchOnce(env, { tasks: [{ agent: "a", task: "t", model: "override" }] }, { models: AVAIL });
	assert.equal(modelOf(at(r.argvs, 0)), "override");
	assert.doesNotMatch(r.text, /status: failed/);
});

const BAD_OVERRIDES = [
	["empty", ""],
	["whitespace", "   "],
	["leading dash", "-x"],
	["trimmed leading dash", "  --evil "],
] as const satisfies readonly (readonly [string, string])[];

for (const [label, bad] of BAD_OVERRIDES) {
	for (const avail of [AVAIL, undefined]) {
		test(`${label} override fails only that task (${avail ? "enumerable" : "unenumerable"})`, async () => {
			const env = setup({ a: null, b: null });
			const r = await dispatchOnce(env, { tasks: [{ agent: "a", task: "t", model: bad }, { agent: "b", task: "t" }] }, avail ? { models: avail } : {});
			assert.equal(r.argvs.length, 1);
			assert.match(r.text, /status: failed/);
			assert.match(r.text, /status: ok/);
			assert.match(r.text, /agent "a"/);
			assert.ok(!at(r.argvs, 0).includes(bad.trim() || "\u0000"));
		});
	}
}

test("padded valid override is trimmed", async () => {
	const env = setup({ a: null });
	const r = await dispatchOnce(env, { tasks: [{ agent: "a", task: "t", model: "  p/override  " }] }, { models: AVAIL });
	assert.equal(modelOf(at(r.argvs, 0)), "p/override");
});

test("header shows attempted id for failed override", async () => {
	const env = setup({ a: "p/declared" });
	const r = await dispatchOnce(env, { tasks: [{ agent: "a", task: "t", model: "p/nope" }] }, { models: AVAIL });
	assert.match(headerOf(r.text), /p\/nope/);
	const r2 = await dispatchOnce(setup({ a: null }), { tasks: [{ agent: "a", task: "t", model: "-x" }] });
	assert.match(headerOf(r2.text), /-x/);
});

test("unknown declared model does not fail batch when override is set", async () => {
	const env = setup({ a: "p/gone" });
	const r = await dispatchOnce(env, { tasks: [{ agent: "a", task: "t", model: "p/override" }] }, { models: AVAIL });
	assert.equal(r.argvs.length, 1);
	assert.equal(modelOf(at(r.argvs, 0)), "p/override");
});

const BEDROCK = [
	{ provider: "amazon-bedrock", id: "anthropic.claude-haiku-4-5-20251001-v1:0" },
	{ provider: "anthropic", id: "claude-x" },
] as const satisfies readonly FakeModelRef[];

const MODEL_ID_CASES = [
	["anthropic.claude-haiku-4-5-20251001-v1:0", true],
	["amazon-bedrock/anthropic.claude-haiku-4-5-20251001-v1:0", true],
	["amazon-bedrock/anthropic.claude-haiku-4-5-20251001-v1:0:high", true],
	["anthropic/claude-x:high", true],
	["claude-x:minimal", true],
	["anthropic/claude-x", true],
	["claude-x", true],
	["anthropic/claude-x:bogus", false],
	["amazon-bedrock/anthropic.claude-haiku-4-5-20251001-v1", false],
	["anthropic/claude-x:0", false],
] as const satisfies readonly (readonly [string, boolean])[];

for (const [model, ok] of MODEL_ID_CASES) {
	test(`model id ${model} is ${ok ? "accepted" : "rejected"}`, async () => {
		const env = setup({ a: null });
		const r = await dispatchOnce(env, { tasks: [{ agent: "a", task: "t", model }] }, { models: BEDROCK });
		if (ok) {
			assert.equal(r.argvs.length, 1, r.text);
			assert.equal(modelOf(at(r.argvs, 0)), model);
		} else {
			assert.equal(r.argvs.length, 0);
			assert.match(r.text, /not available to this session/);
		}
	});
}
