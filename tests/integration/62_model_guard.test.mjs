import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTmpDir, makeAgentDefinition, makeFakeCtx, makeResolvedConfig, fakeInvocation } from "../support/unit-harness.mjs";
import { importSrc } from "../support/src.mjs";
import { messageScript, messageEnd, makeDispatchEnv, fakePiOverlay, withEnv, loadExtension, startSession, readCaptures } from "../support/dispatch-harness.mjs";

const { runTask, newRunningResult } = await importSrc("dispatch.ts");
const { discoverAgents } = await importSrc("agents/discovery.ts");

const BAD = ["-x", "--extension=/tmp/x"];
const AVAIL = [{ provider: "p", id: "m" }];
const REGISTRIES = {
	empty: () => [],
	unreadable: () => {
		throw new Error("registry unreadable");
	},
	nonEmpty: () => AVAIL,
};
const invalidText = (m) => `model "${m}" is invalid (must be non-empty and must not start with "-"). Not spawned.`;

function setup(agents) {
	const env = makeDispatchEnv("mg", { extensionsDir: true, capture: "cap.jsonl", script: messageScript({ chunks: [messageEnd()] }) });
	for (const name of agents) makeAgentDefinition(env.root, name, { tools: [] });
	return env;
}

async function dispatch(env, params, { registry, model } = {}) {
	return withEnv(fakePiOverlay(env), async () => {
		const { state } = await loadExtension();
		const ctx = makeFakeCtx({ cwd: env.project, model });
		if (registry) ctx.modelRegistry = { getAvailable: registry };
		const out = await state.tool.execute("c", params, undefined, undefined, ctx);
		const argvs = fs.existsSync(env.capture) ? readCaptures(env.capture).map((c) => c.argv) : [];
		return { out, text: out.content[0].text, argvs };
	});
}

for (const bad of BAD) {
	for (const [label, registry] of Object.entries(REGISTRIES)) {
		test(`override "${bad}" with ${label} model list: failed, nothing spawned, exact error`, async () => {
			const env = setup(["a"]);
			const r = await dispatch(env, { tasks: [{ agent: "a", task: "t", model: bad }] }, { registry });
			assert.equal(r.argvs.length, 0);
			assert.equal(r.out.details.results[0].status, "failed");
			assert.equal(
				r.out.details.results[0].error,
				`agent "a": model override "${bad}" is invalid (must be non-empty and must not start with "-"). Not spawned.`,
			);
		});
	}
}

for (const [label, registry] of Object.entries(REGISTRIES)) {
	test(`session fallback model "--extension=/tmp/x" with ${label} model list: failed, nothing spawned, exact error`, async () => {
		const env = setup(["a"]);
		const r = await dispatch(env, { tasks: [{ agent: "a", task: "t" }] }, { registry, model: { provider: "--extension=/tmp", id: "x" } });
		assert.equal(r.argvs.length, 0);
		assert.equal(r.out.details.results[0].status, "failed");
		assert.equal(r.out.details.results[0].error, `agent "a": ${invalidText("--extension=/tmp/x")}`);
	});
}

test("session fallback model starting with '-' (provider '-p') is refused with the exact error", async () => {
	const env = setup(["a"]);
	const r = await dispatch(env, { tasks: [{ agent: "a", task: "t" }] }, { model: { provider: "-p", id: "m" } });
	assert.equal(r.argvs.length, 0);
	assert.equal(r.out.details.results[0].status, "failed");
	assert.equal(r.out.details.results[0].error, `agent "a": ${invalidText("-p/m")}`);
});

async function directRun(agent, extra = {}) {
	const projectDir = mkTmpDir("mg-direct-project-");
	const root = mkTmpDir("mg-direct-agents-");
	const captureFile = path.join(projectDir, "cap.jsonl");
	fs.writeFileSync(captureFile, "");
	const scriptFile = path.join(projectDir, "script.json");
	fs.writeFileSync(scriptFile, JSON.stringify(messageScript({ chunks: [messageEnd()] })));
	const def = makeAgentDefinition(root, "d", { tools: [] });
	Object.assign(def, agent);
	return withEnv({ FAKE_PI_SCRIPT: scriptFile, FAKE_PI_CAPTURE: captureFile }, async () => {
		const result = await runTask({
			invocation: fakeInvocation(),
			agent: def,
			request: { agent: "d", task: "t", ...(extra.request ?? {}) },
			index: 0,
			parentCwd: projectDir,
			agentDir: root,
			config: makeResolvedConfig(),
			fallbackModel: extra.fallbackModel,
			result: newRunningResult(0, { agent: "d", task: "t" }),
		});
		const spawned = fs.readFileSync(captureFile, "utf-8").split("\n").filter(Boolean).length;
		return { result, spawned };
	});
}

for (const [label, agent, extra, shown] of [
	["agent model leading dash", { model: "-x" }, {}, "-x"],
	["agent model option-like", { model: "--extension=/tmp/x" }, {}, "--extension=/tmp/x"],
	["fallback whitespace", {}, { fallbackModel: "   " }, "   "],
	["fallback empty", {}, { fallbackModel: "" }, ""],
	["fallback leading dash", {}, { fallbackModel: "-y" }, "-y"],
	["request model whitespace", {}, { request: { model: "  " } }, "  "],
]) {
	test(`runTask final model guard: ${label}`, async () => {
		const { result, spawned } = await directRun(agent, extra);
		assert.equal(spawned, 0);
		assert.equal(result.status, "failed");
		assert.equal(result.error, `agent "d": ${invalidText(shown)}`);
	});
}

test("runTask: a valid agent model still spawns", async () => {
	const { result, spawned } = await directRun({ model: "p/ok" });
	assert.equal(spawned, 1);
	assert.equal(result.status, "ok");
});

for (const bad of BAD) {
	test(`discovery: agent frontmatter model "${bad}" is not loaded and is diagnosed`, () => {
		const agentDir = mkTmpDir("mg-disc-");
		const root = path.join(agentDir, "agents");
		fs.mkdirSync(root, { recursive: true });
		const badDef = makeAgentDefinition(root, "bad", { model: bad });
		makeAgentDefinition(root, "good", { model: "p/m" });
		const found = discoverAgents(agentDir, "user", agentDir);
		assert.deepEqual(found.agents.map((a) => a.name), ["good"]);
		assert.deepEqual(found.diagnostics, [{ path: badDef.agentFile, reason: `invalid model "${bad}" (must not start with "-")` }]);
	});
}

test("an agent whose frontmatter model starts with '-' is refused as unknown at dispatch and reported at session_start", async () => {
	const env = makeDispatchEnv("mg-fm", { extensionsDir: true, capture: "cap.jsonl" });
	const bad = makeAgentDefinition(env.root, "bad", { model: "-x" });
	const r = await dispatch(env, { tasks: [{ agent: "bad", task: "t" }] });
	assert.equal(r.argvs.length, 0);
	assert.equal(r.out.isError, true);
	assert.match(r.text, /unknown agent "bad"/);
	const notes = await withEnv(fakePiOverlay(env), async () => {
		const { state } = await loadExtension();
		const out = [];
		const ctx = makeFakeCtx({ cwd: env.project });
		ctx.ui.notify = (m) => out.push(m);
		await startSession(state, ctx);
		return out;
	});
	assert.ok(notes.some((n) => n.includes(bad.agentFile) && n.includes('invalid model "-x" (must not start with "-")')), notes.join("\n"));
});

test("session_start: unknown declared model diagnostic does not say 'skipped' and names the agent file", async () => {
	const env = makeDispatchEnv("mg-unk", { extensionsDir: true });
	const a = makeAgentDefinition(env.root, "a", { model: "p/ghost" });
	const notes = await withEnv(fakePiOverlay(env), async () => {
		const { state } = await loadExtension();
		const out = [];
		const ctx = makeFakeCtx({ cwd: env.project });
		ctx.ui.notify = (m) => out.push(m);
		ctx.modelRegistry = { getAvailable: () => AVAIL };
		await startSession(state, ctx);
		return out;
	});
	const hits = notes.filter((n) => n.includes('model "p/ghost"'));
	assert.equal(hits.length, 1, notes.join("\n"));
	assert.ok(hits[0].includes(a.agentFile));
	assert.doesNotMatch(hits[0], /skipped/);
	assert.match(hits[0], /not among the models available/);
});
