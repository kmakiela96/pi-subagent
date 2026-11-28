import test from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import * as fs from "node:fs";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { makeAgentDefinition, makeFakeCtx } from "../support/unit-harness.mjs";
import { makeDispatchEnv, writeAgentWithConfigs, fakePiOverlay, withEnv, loadExtension, spawnCount } from "../support/dispatch-harness.mjs";

function build({ user = [], project = [] }) {
	const env = makeDispatchEnv("ds", { extensionsDir: true, log: true });
	for (const n of user) writeAgentWithConfigs(env.root, n, { tools: ["read"] });
	const root = path.join(env.project, ".pi", "agents");
	fs.mkdirSync(root, { recursive: true });
	for (const n of project) makeAgentDefinition(root, n, { tools: ["read"], description: `PROJ-${n}` });
	return env;
}

async function dispatch(env, tasks, { params = {}, ctx = {} } = {}) {
	return withEnv(fakePiOverlay(env), async () => {
		const { state } = await loadExtension();
		const out = await state.tool.execute("c", { tasks, ...params }, undefined, undefined, makeFakeCtx({ cwd: env.project, ...ctx }));
		return { out, text: out.content[0].text, spawned: spawnCount(env.log) };
	});
}

test("project agent is found without passing agentScope", async () => {
	const env = build({ project: ["pa"] });
	trust(env);
	const r = await dispatch(env, [{ agent: "pa", task: "t" }]);
	assert.equal(r.out.isError, false, r.text);
	assert.equal(r.out.details.agentScope, "both");
	assert.equal(r.spawned, 1);
});

test("falls back to the user agent when the project lacks it", async () => {
	const env = build({ user: ["ua"], project: ["pa"] });
	const r = await dispatch(env, [{ agent: "ua", task: "t" }]);
	assert.equal(r.out.isError, false, r.text);
	assert.equal(r.spawned, 1);
});

test("project overrides a same-named user agent by default", async () => {
	const env = build({ user: ["dup"], project: ["dup"] });
	trust(env);
	const r = await dispatch(env, [{ agent: "dup", task: "t" }]);
	assert.equal(r.out.isError, false, r.text);
	assert.match(JSON.stringify(r.out.details.results[0]), /project/);
});

test('explicit agentScope "user" ignores project agents', async () => {
	const env = build({ user: ["ua"], project: ["pa"] });
	const r = await dispatch(env, [{ agent: "pa", task: "t" }], { params: { agentScope: "user" } });
	assert.equal(r.out.isError, true);
	assert.match(r.text, /unknown agent "pa"/);
	assert.equal(r.spawned, 0);
});

test("untrusted project: default scope still gates a selected project agent (no UI refuses, UI declined cancels, UI approved runs)", async () => {
	const env = build({ project: ["pa"] });
	let r = await dispatch(env, [{ agent: "pa", task: "t" }], { ctx: { isProjectTrusted: false, hasUI: false } });
	assert.equal(r.out.isError, true);
	assert.match(r.text, /affirmatively trusted project/);
	assert.equal(r.spawned, 0);

	const declined = await withEnv(fakePiOverlay(env), async () => {
		const { state } = await loadExtension();
		const ctx = makeFakeCtx({ cwd: env.project, isProjectTrusted: false, hasUI: true });
		ctx.ui.confirm = async () => false;
		return state.tool.execute("c", { tasks: [{ agent: "pa", task: "t" }] }, undefined, undefined, ctx);
	});
	assert.equal(declined.isError, true);
	assert.match(declined.content[0].text, /not approved/);
	assert.equal(spawnCount(env.log), 0);
});

test("untrusted project: a user agent is not gated", async () => {
	const env = build({ user: ["ua"], project: ["pa"] });
	const r = await dispatch(env, [{ agent: "ua", task: "t" }], { ctx: { isProjectTrusted: false, hasUI: false } });
	assert.equal(r.out.isError, false, r.text);
});

function trust(env) {
	new ProjectTrustStore(env.agentDir).set(env.project, true);
}

test("regression: pi's implicit trust (isProjectTrusted true, no store entry, no -a) does not trust a project agent", async () => {
	const env = build({ project: ["pa"] });
	const r = await dispatch(env, [{ agent: "pa", task: "t" }], { ctx: { isProjectTrusted: true, hasUI: false } });
	assert.equal(r.out.isError, true);
	assert.match(r.text, /require an affirmatively trusted project; this run cannot prompt\./);
	assert.equal(r.spawned, 0);
});

async function describeSession(env, ctxOpts = {}) {
	return withEnv(fakePiOverlay(env), async () => {
		const { state } = await loadExtension();
		const { startSession } = await import("../support/dispatch-harness.mjs");
		await startSession(state, makeFakeCtx({ cwd: env.project, ...ctxOpts }));
		return state.tool.description;
	});
}

test("regression: implicit trust does not list project agents in the description", async () => {
	const env = build({ user: ["ua"], project: ["pa"] });
	const d = await describeSession(env, { isProjectTrusted: true });
	assert.ok(!d.includes("PROJ-pa"), d);
	assert.ok(d.includes("ua"), d);
});

test("regression: untrusted project, same-named user agent is annotated as shadowed, not listed plainly", async () => {
	const env = build({ user: ["dup"], project: ["dup"] });
	const d = await describeSession(env, { isProjectTrusted: false });
	assert.ok(!d.includes("PROJ-dup"), d);
	assert.match(d, /- dup \(shadowed by a project agent; use agentScope "user"\):/);
});

test("regression: an affirmatively trusted project lists the project agent and drops the shadowed user entry", async () => {
	const env = build({ user: ["dup"], project: ["dup"] });
	trust(env);
	const d = await describeSession(env, { isProjectTrusted: true });
	assert.match(d, /- dup \(project\): PROJ-dup/);
	assert.ok(!d.includes("shadowed by a project agent"), d);
	const r = await dispatch(env, [{ agent: "dup", task: "t" }], { ctx: { isProjectTrusted: true, hasUI: false } });
	assert.equal(r.out.isError, false, r.text);
});
