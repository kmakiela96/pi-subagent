import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { RUNTIME, importSrc } from "../support/src.mjs";
import { mkTmpDir } from "../support/paths.mjs";
import { makeAgentDefinition, fakeInvocation, makeResolvedConfig } from "../support/unit-harness.mjs";
import { makeDispatchEnv, withEnv, readCaptures, extensionArgs } from "../support/dispatch-harness.mjs";

const mod = await importSrc("dispatch.ts");

function opts(env, agent, req, i, config) {
	return {
		invocation: fakeInvocation(),
		agent,
		request: req,
		index: i,
		parentCwd: env.project,
		agentDir: env.agentDir,
		config,
		result: mod.newRunningResult(i, req),
		validatedTemplateTools: [],
	};
}

test("a task whose cwd resolution throws fails alone; its sibling still runs and reports", async () => {
	const env = makeDispatchEnv("iso", { capture: "capture.log" });
	const agent = makeAgentDefinition(env.root, "plain", { tools: ["read"] });
	const outside = mkTmpDir("iso-outside-");
	const throwing = makeResolvedConfig();
	Object.defineProperty(throwing, "cwdAllowlist", {
		get() {
			throw new Error("allowlist exploded");
		},
	});
	const reqs = [{ agent: "plain", task: "t0", cwd: outside }, { agent: "plain", task: "t1" }];
	const out = await withEnv({ FAKE_PI_SCRIPT: env.script, FAKE_PI_CAPTURE: env.capture }, () =>
		mod.mapWithConcurrency(reqs, 2, (req, i) => mod.runTask(opts(env, agent, req, i, i === 0 ? throwing : makeResolvedConfig()))),
	);
	assert.equal(out.length, 2);
	assert.equal(out[0].status, "failed");
	assert.match(out[0].error, /allowlist exploded/);
	assert.equal(out[0].running, false);
	assert.equal(out[1].status, "ok", out[1].error);
	assert.equal(readCaptures(env.capture).length, 1);
});

test("a tools config added after validation still loads the runtime at spawn", async () => {
	const env = makeDispatchEnv("late", { capture: "capture.log" });
	const agent = makeAgentDefinition(env.root, "late", { tools: ["read", "write"] });
	fs.mkdirSync(path.join(agent.dir, "tools"));
	const validated = [];
	fs.writeFileSync(path.join(agent.dir, "tools", "write.config.json"), JSON.stringify({ blockedPaths: ["src/**"] }));
	const req = { agent: "late", task: "t" };
	await withEnv({ FAKE_PI_SCRIPT: env.script, FAKE_PI_CAPTURE: env.capture }, () =>
		mod.runTask({ ...opts(env, agent, req, 0, makeResolvedConfig()), validatedTemplateTools: validated }),
	);
	const caps = readCaptures(env.capture);
	assert.equal(caps.length, 1);
	assert.equal(extensionArgs(caps[0].argv)[0], RUNTIME);
	assert.equal(caps[0].env.PI_SUBAGENT_DIR, path.resolve(agent.dir));
});

for (const [label, setup] of [
	["an empty tools directory", (dir) => fs.mkdirSync(path.join(dir, "tools"))],
	["an absent tools directory", () => {}],
]) {
	test(`${label} spawns without the runtime and succeeds`, async () => {
		const env = makeDispatchEnv("notools", { capture: "capture.log" });
		const agent = makeAgentDefinition(env.root, "p1-model", { tools: [] });
		setup(agent.dir);
		const req = { agent: "p1-model", task: "t" };
		const out = await withEnv({ FAKE_PI_SCRIPT: env.script, FAKE_PI_CAPTURE: env.capture }, () =>
			mod.runTask(opts(env, agent, req, 0, makeResolvedConfig())),
		);
		assert.equal(out.status, "ok", out.error);
		const caps = readCaptures(env.capture);
		assert.equal(caps.length, 1);
		assert.ok(!caps[0].argv.includes(RUNTIME));
		assert.equal(caps[0].env.PI_SUBAGENT_DIR, undefined);
	});
}

test("an unreadable tools directory refuses the spawn", { skip: process.getuid?.() === 0 }, async () => {
	const env = makeDispatchEnv("unreadable", { capture: "capture.log" });
	const agent = makeAgentDefinition(env.root, "locked", { tools: [] });
	const toolsDir = path.join(agent.dir, "tools");
	fs.mkdirSync(toolsDir);
	fs.chmodSync(toolsDir, 0o000);
	try {
		const req = { agent: "locked", task: "t" };
		const out = await withEnv({ FAKE_PI_SCRIPT: env.script, FAKE_PI_CAPTURE: env.capture }, () =>
			mod.runTask(opts(env, agent, req, 0, makeResolvedConfig())),
		);
		assert.equal(out.status, "failed");
		assert.match(out.error, /cannot read tools directory/);
		assert.equal(readCaptures(env.capture).length, 0);
	} finally {
		fs.chmodSync(toolsDir, 0o755);
	}
});
