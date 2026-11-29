import test from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import * as fs from "node:fs";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { agentDefinition } from "../support/agents.ts";
import { at } from "../support/at.ts";
import type { FakeCtxOptions } from "../support/unit-harness.ts";
import { makeDispatchEnv, dispatchCounted as dispatch, dispatchOnce, openSession, spawnCount, type DispatchEnv } from "../support/dispatch-harness.ts";

interface BuildSpec {
	readonly user?: readonly string[];
	readonly project?: readonly string[];
}

function build({ user = [], project = [] }: BuildSpec): DispatchEnv {
	const env = makeDispatchEnv("ds", { extensionsDir: true, log: true });
	for (const n of user) agentDefinition(env.root, n, { tools: ["read"] });
	const root = path.join(env.project, ".pi", "agents");
	fs.mkdirSync(root, { recursive: true });
	for (const n of project) agentDefinition(root, n, { tools: ["read"], description: `PROJ-${n}` });
	return env;
}

function trust(env: DispatchEnv): void {
	new ProjectTrustStore(env.agentDir).set(env.project, true);
}

async function describeSession(env: DispatchEnv, ctxOpts: FakeCtxOptions = {}): Promise<string> {
	return (await openSession(env, ctxOpts)).description;
}

test("project agent is found without passing agentScope", async () => {
	const env = build({ project: ["pa"] });
	trust(env);
	const r = await dispatch(env, [{ agent: "pa", task: "t" }]);
	assert.equal(r.out.isError, false, r.text);
	assert.equal(r.details.agentScope, "both");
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
	assert.match(JSON.stringify(at(r.details.results, 0)), /project/);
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
	const r = await dispatch(env, [{ agent: "pa", task: "t" }], { ctx: { isProjectTrusted: false, hasUI: false } });
	assert.equal(r.out.isError, true);
	assert.match(r.text, /affirmatively trusted project/);
	assert.equal(r.spawned, 0);

	const declined = await dispatchOnce(env, { tasks: [{ agent: "pa", task: "t" }] }, { isProjectTrusted: false, hasUI: true, confirm: async () => false });
	assert.equal(declined.out.isError, true);
	assert.match(declined.text, /not approved/);
	assert.ok(env.log);
	assert.equal(spawnCount(env.log), 0);

	const approved = await dispatchOnce(env, { tasks: [{ agent: "pa", task: "t" }] }, { isProjectTrusted: false, hasUI: true, confirm: async () => true });
	assert.equal(approved.out.isError, false, approved.text);
	assert.equal(spawnCount(env.log), 1);
});

test("untrusted project: a user agent is not gated", async () => {
	const env = build({ user: ["ua"], project: ["pa"] });
	const r = await dispatch(env, [{ agent: "ua", task: "t" }], { ctx: { isProjectTrusted: false, hasUI: false } });
	assert.equal(r.out.isError, false, r.text);
});

test("regression: pi's implicit trust (isProjectTrusted true, no store entry, no -a) does not trust a project agent", async () => {
	const env = build({ project: ["pa"] });
	const r = await dispatch(env, [{ agent: "pa", task: "t" }], { ctx: { isProjectTrusted: true, hasUI: false } });
	assert.equal(r.out.isError, true);
	assert.match(r.text, /require an affirmatively trusted project; this run cannot prompt\./);
	assert.equal(r.spawned, 0);
});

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
