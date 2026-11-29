import test from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import * as fs from "node:fs";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { agentDefinition } from "../support/agents.ts";
import { at } from "../support/at.ts";
import type { SubagentJson } from "../support/config.ts";
import { makeDispatchEnv, dispatchOnce, spawnCount, type DispatchEnv } from "../support/dispatch-harness.ts";
import type { FakeNotice } from "../support/unit-harness.ts";

function build(global?: SubagentJson): DispatchEnv {
	const env = makeDispatchEnv("cpa", { extensionsDir: true, log: true, ...(global ? { global } : {}) });
	const root = path.join(env.project, ".pi", "agents");
	fs.mkdirSync(root, { recursive: true });
	agentDefinition(root, "pa", { tools: ["read"], description: "PROJ-pa" });
	return env;
}

interface RunOptions {
	readonly trusted?: boolean;
	readonly hasUI?: boolean;
	readonly answer?: boolean;
}

interface RunResult {
	readonly out: Awaited<ReturnType<typeof dispatchOnce>>["out"];
	readonly text: string;
	readonly calls: { readonly confirm: readonly string[]; readonly notify: readonly FakeNotice[] };
	readonly spawned: number;
}

async function run(env: DispatchEnv, { trusted = false, hasUI = true, answer = true }: RunOptions = {}): Promise<RunResult> {
	const confirm: string[] = [];
	if (trusted) new ProjectTrustStore(env.agentDir).set(env.project, true);
	const r = await dispatchOnce(
		env,
		{ tasks: [{ agent: "pa", task: "t" }] },
		{
			isProjectTrusted: false,
			hasUI,
			confirm: async (message) => {
				confirm.push(message);
				return answer;
			},
		},
	);
	assert.ok(env.log);
	return { out: r.out, text: r.text, calls: { confirm, notify: r.notices }, spawned: spawnCount(env.log) };
}

test("confirmProjectAgents default (true): untrusted project prompts via confirm, no notify", async () => {
	const env = build();
	const r = await run(env);
	assert.equal(r.out.isError, false, r.text);
	assert.equal(r.calls.confirm.length, 1);
	assert.equal(r.calls.notify.length, 0);
	assert.equal(r.spawned, 1);
});

test("confirmProjectAgents true: declining cancels and spawns nothing", async () => {
	const env = build({ confirmProjectAgents: true });
	const r = await run(env, { answer: false });
	assert.equal(r.out.isError, true);
	assert.match(r.text, /not approved/);
	assert.equal(r.calls.confirm.length, 1);
	assert.equal(r.spawned, 0);
});

test("confirmProjectAgents false: no confirm, one warning notify, agent runs", async () => {
	const env = build({ confirmProjectAgents: false });
	const r = await run(env, { answer: false });
	assert.equal(r.out.isError, false, r.text);
	assert.equal(r.calls.confirm.length, 0);
	assert.equal(r.calls.notify.length, 1);
	const note = at(r.calls.notify, 0);
	assert.match(note.message, /confirmation disabled by confirmProjectAgents/);
	assert.equal(note.type, "warning");
	assert.equal(r.spawned, 1);
});

for (const setting of [true, false] as const) {
	test(`headless run still refuses with confirmProjectAgents ${setting}`, async () => {
		const env = build({ confirmProjectAgents: setting });
		const r = await run(env, { hasUI: false });
		assert.equal(r.out.isError, true);
		assert.match(r.text, /affirmatively trusted project/);
		assert.equal(r.calls.confirm.length, 0);
		assert.equal(r.calls.notify.length, 0);
		assert.equal(r.spawned, 0);
	});

	test(`trusted project never prompts or notifies with confirmProjectAgents ${setting}`, async () => {
		const env = build({ confirmProjectAgents: setting });
		const r = await run(env, { trusted: true });
		assert.equal(r.out.isError, false, r.text);
		assert.equal(r.calls.confirm.length, 0);
		assert.equal(r.calls.notify.length, 0);
		assert.equal(r.spawned, 1);
	});
}
