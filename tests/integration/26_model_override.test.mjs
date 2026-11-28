import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { makeAgentDefinition, makeFakeCtx } from "../support/unit-harness.mjs";
import { messageScript, messageEnd, makeDispatchEnv, fakePiOverlay, withEnv, loadExtension, readCaptures } from "../support/dispatch-harness.mjs";

function setup(agents) {
	const env = makeDispatchEnv("mo", { extensionsDir: true, capture: "cap.jsonl", script: messageScript({ chunks: [messageEnd()] }) });
	for (const [name, model] of Object.entries(agents)) {
		const { dir } = makeAgentDefinition(env.root, name, { tools: [] });
		if (model) {
			const f = path.join(dir, "AGENT.md");
			const t = fs.readFileSync(f, "utf-8");
			fs.writeFileSync(f, t.replace(/^---\n/, `---\nmodel: ${model}\n`));
		}
	}
	return env;
}

async function dispatch(env, params, ctxExtra = {}) {
	return withEnv(fakePiOverlay(env), async () => {
		const { state } = await loadExtension();
		const ctx = makeFakeCtx({ cwd: env.project, ...ctxExtra });
		if (ctxExtra.available) ctx.modelRegistry = { getAvailable: () => ctxExtra.available };
		const out = await state.tool.execute("c", params, undefined, undefined, ctx);
		const argvs = fs.existsSync(env.capture) ? readCaptures(env.capture).map((c) => c.argv) : [];
		return { out, text: out.content[0].text, argvs };
	});
}

const modelOf = (argv) => { const i = argv.indexOf("--model"); return i < 0 ? null : argv[i + 1]; };
const AVAIL = [
	{ provider: "p", id: "declared" },
	{ provider: "p", id: "override" },
	{ provider: "p", id: "session" },
];

test("override beats declared model and is shown in the header", async () => {
	const env = setup({ a: "p/declared" });
	const r = await dispatch(env, { tasks: [{ agent: "a", task: "t", model: "p/override" }] }, { available: AVAIL });
	assert.equal(r.argvs.length, 1);
	assert.equal(modelOf(r.argvs[0]), "p/override");
	const header = r.text.split("\n").find((l) => l.startsWith("### task 1/1"));
	assert.match(header, /p\/override/);
	assert.doesNotMatch(header, /p\/declared/);
});

test("override works on the single-task alias", async () => {
	const env = setup({ a: "p/declared" });
	const r = await dispatch(env, { agent: "a", task: "t", model: "p/override" }, { available: AVAIL });
	assert.equal(modelOf(r.argvs[0]), "p/override");
});

test("unknown override fails only that task; sibling still runs", async () => {
	const env = setup({ a: "p/declared", b: null });
	const r = await dispatch(env, { tasks: [{ agent: "a", task: "t", model: "p/nope" }, { agent: "b", task: "t" }] }, { available: AVAIL, model: { provider: "p", id: "session" } });
	assert.equal(r.argvs.length, 1);
	assert.equal(modelOf(r.argvs[0]), "p/session");
	assert.match(r.text, /status: failed/);
	assert.match(r.text, /status: ok/);
	assert.match(r.text, /agent "a"/);
	assert.match(r.text, /"p\/nope"/);
	assert.match(r.text, /"p\/declared"/);
});

test("unknown declared model still fails the whole call", async () => {
	const env = setup({ a: "p/ghost", b: null });
	const r = await dispatch(env, { tasks: [{ agent: "a", task: "t" }, { agent: "b", task: "t" }] }, { available: AVAIL });
	assert.equal(r.out.isError, true);
	assert.equal(r.argvs.length, 0);
	assert.match(r.text, /declares model "p\/ghost"/);
});

test("no override leaves spawn args unchanged and matches literal baseline", async () => {
	const env = setup({ a: "p/declared", b: null });
	const r = await dispatch(env, { tasks: [{ agent: "a", task: "t" }, { agent: "b", task: "t" }] }, { available: AVAIL, model: { provider: "p", id: "session" } });
	const byModel = r.argvs.map(modelOf).sort();
	assert.deepEqual(byModel, ["p/declared", "p/session"]);
	for (const argv of r.argvs) assert.ok(!argv.includes("model:"));
	const norm = (argv) => argv.map((x) => (x.includes("prompt-") || x.includes("pi-subagent-") || x.startsWith("/") ? "<path>" : x));
	const a = r.argvs.find((v) => modelOf(v) === "p/declared");
	const b = r.argvs.find((v) => modelOf(v) === "p/session");
	assert.deepEqual(norm(a), norm(b).map((x, i) => (i > 0 && norm(b)[i - 1] === "--model" ? "p/declared" : x)));
	const i = a.indexOf("--model");
	assert.deepEqual(a.slice(i, i + 2), ["--model", "p/declared"]);
	assert.equal(a.filter((x) => x === "--model").length, 1);
	assert.equal(b.filter((x) => x === "--model").length, 1);
	const withUndefined = await dispatch(setup({ a: "p/declared" }), { tasks: [{ agent: "a", task: "t", model: undefined }] }, { available: AVAIL });
	const plain = await dispatch(setup({ a: "p/declared" }), { tasks: [{ agent: "a", task: "t" }] }, { available: AVAIL });
	const strip = (a) => a.filter((x) => !x.includes("prompt-") && !x.includes("pi-subagent-"));
	assert.deepEqual(strip(withUndefined.argvs[0]), strip(plain.argvs[0]));
});

test("unenumerable model list treats the override as known", async () => {
	const env = setup({ a: null });
	const r = await dispatch(env, { tasks: [{ agent: "a", task: "t", model: "whatever/x" }] });
	assert.equal(modelOf(r.argvs[0]), "whatever/x");
	assert.doesNotMatch(r.text, /status: failed/);
});

const headerOf = (text) => text.split("\n").find((l) => l.startsWith("### task 1/"));

test("bare-id override is accepted like a bare declared model", async () => {
	const env = setup({ a: null });
	const r = await dispatch(env, { tasks: [{ agent: "a", task: "t", model: "override" }] }, { available: AVAIL });
	assert.equal(modelOf(r.argvs[0]), "override");
	assert.doesNotMatch(r.text, /status: failed/);
});

for (const [label, bad] of [["empty", ""], ["whitespace", "   "], ["leading dash", "-x"], ["trimmed leading dash", "  --evil "]]) {
	for (const avail of [AVAIL, undefined]) {
		test(`${label} override fails only that task (${avail ? "enumerable" : "unenumerable"})`, async () => {
			const env = setup({ a: null, b: null });
			const r = await dispatch(env, { tasks: [{ agent: "a", task: "t", model: bad }, { agent: "b", task: "t" }] }, avail ? { available: avail } : {});
			assert.equal(r.argvs.length, 1);
			assert.match(r.text, /status: failed/);
			assert.match(r.text, /status: ok/);
			assert.match(r.text, /agent "a"/);
			assert.ok(!r.argvs[0].includes(bad.trim() || "\u0000"));
		});
	}
}

test("padded valid override is trimmed", async () => {
	const env = setup({ a: null });
	const r = await dispatch(env, { tasks: [{ agent: "a", task: "t", model: "  p/override  " }] }, { available: AVAIL });
	assert.equal(modelOf(r.argvs[0]), "p/override");
});

test("header shows attempted id for failed override", async () => {
	const env = setup({ a: "p/declared" });
	const r = await dispatch(env, { tasks: [{ agent: "a", task: "t", model: "p/nope" }] }, { available: AVAIL });
	assert.match(headerOf(r.text), /p\/nope/);
	const r2 = await dispatch(setup({ a: null }), { tasks: [{ agent: "a", task: "t", model: "-x" }] });
	assert.match(headerOf(r2.text), /-x/);
});

test("unknown declared model does not fail batch when override is set", async () => {
	const env = setup({ a: "p/gone" });
	const r = await dispatch(env, { tasks: [{ agent: "a", task: "t", model: "p/override" }] }, { available: AVAIL });
	assert.equal(r.argvs.length, 1);
	assert.equal(modelOf(r.argvs[0]), "p/override");
});

const BEDROCK = [
	{ provider: "amazon-bedrock", id: "anthropic.claude-haiku-4-5-20251001-v1:0" },
	{ provider: "anthropic", id: "claude-x" },
];

for (const [model, ok] of [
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
]) {
	test(`model id ${model} is ${ok ? "accepted" : "rejected"}`, async () => {
		const env = setup({ a: null });
		const r = await dispatch(env, { tasks: [{ agent: "a", task: "t", model }] }, { available: BEDROCK });
		if (ok) {
			assert.equal(r.argvs.length, 1, r.text);
			assert.equal(modelOf(r.argvs[0]), model);
		} else {
			assert.equal(r.argvs.length, 0);
			assert.match(r.text, /not available to this session/);
		}
	});
}
