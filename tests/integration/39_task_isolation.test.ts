import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { RUNTIME, importSrc, SRC_FILES } from "../support/src.ts";
import { mkTmpDir } from "../support/paths.ts";
import { agentDefinition, type WriteTemplateConfig } from "../support/agents.ts";
import { at } from "../support/at.ts";
import { fakeInvocation, makeResolvedConfig } from "../support/unit-harness.ts";
import { makeDispatchEnv, withEnv, capturesOf, fakePiEnvFor, extensionArgs, type DispatchEnv } from "../support/dispatch-harness.ts";
import type { AgentDefinition, ResolvedConfig, TaskRequest, TaskStatus } from "../support/types.ts";
import type { RunOptions } from "../../extensions/subagent/dispatch.ts";

const mod = await importSrc<typeof import("../../extensions/subagent/dispatch.ts")>(SRC_FILES.DISPATCH);

function opts(env: DispatchEnv, agent: AgentDefinition, req: TaskRequest, i: number, config: ResolvedConfig): RunOptions {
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
	const agent = agentDefinition(env.root, "plain", { tools: ["read"] });
	const outside = mkTmpDir("iso-outside-");
	const throwing = makeResolvedConfig();
	Object.defineProperty(throwing, "cwdAllowlist", {
		get(): never {
			throw new Error("allowlist exploded");
		},
	});
	const reqs: TaskRequest[] = [{ agent: "plain", task: "t0", cwd: outside }, { agent: "plain", task: "t1" }];
	const out = await withEnv(fakePiEnvFor(env), () =>
		mod.mapWithConcurrency(reqs, 2, (req, i) => mod.runTask(opts(env, agent, req, i, i === 0 ? throwing : makeResolvedConfig()))),
	);
	assert.equal(out.length, 2);
	assert.equal<TaskStatus>(at(out, 0).status, "failed");
	assert.match(at(out, 0).error ?? "", /allowlist exploded/);
	assert.equal(at(out, 0).running, false);
	assert.equal<TaskStatus>(at(out, 1).status, "ok", at(out, 1).error ?? "");
	assert.equal(capturesOf(env).length, 1);
});

test("a tools config added after validation still loads the runtime at spawn", async () => {
	const env = makeDispatchEnv("late", { capture: "capture.log" });
	const agent = agentDefinition(env.root, "late", { tools: ["read", "write"] });
	fs.mkdirSync(path.join(agent.dir, "tools"));
	const validated: string[] = [];
	const config = { blockedPaths: ["src/**"] } satisfies WriteTemplateConfig;
	fs.writeFileSync(path.join(agent.dir, "tools", "write.config.json"), JSON.stringify(config));
	const req: TaskRequest = { agent: "late", task: "t" };
	await withEnv(fakePiEnvFor(env), () => mod.runTask({ ...opts(env, agent, req, 0, makeResolvedConfig()), validatedTemplateTools: validated }));
	const caps = capturesOf(env);
	assert.equal(caps.length, 1);
	assert.equal(at(extensionArgs(at(caps, 0).argv), 0), RUNTIME);
	assert.equal(at(caps, 0).env["PI_SUBAGENT_DIR"], path.resolve(agent.dir));
});

const TOOLS_DIR_CASES = [
	["an empty tools directory", (dir: string): void => void fs.mkdirSync(path.join(dir, "tools"))],
	["an absent tools directory", (): void => {}],
] as const satisfies readonly (readonly [string, (dir: string) => void])[];

for (const [label, setup] of TOOLS_DIR_CASES) {
	test(`${label} spawns without the runtime and succeeds`, async () => {
		const env = makeDispatchEnv("notools", { capture: "capture.log" });
		const agent = agentDefinition(env.root, "p1-model", { tools: [] });
		setup(agent.dir);
		const req: TaskRequest = { agent: "p1-model", task: "t" };
		const out = await withEnv(fakePiEnvFor(env), () => mod.runTask(opts(env, agent, req, 0, makeResolvedConfig())));
		assert.equal<TaskStatus>(out.status, "ok", out.error ?? "");
		const caps = capturesOf(env);
		assert.equal(caps.length, 1);
		assert.ok(!at(caps, 0).argv.includes(RUNTIME));
		assert.equal(at(caps, 0).env["PI_SUBAGENT_DIR"], undefined);
	});
}

test("an unreadable tools directory refuses the spawn", { skip: process.getuid?.() === 0 }, async () => {
	const env = makeDispatchEnv("unreadable", { capture: "capture.log" });
	const agent = agentDefinition(env.root, "locked", { tools: [] });
	const toolsDir = path.join(agent.dir, "tools");
	fs.mkdirSync(toolsDir);
	fs.chmodSync(toolsDir, 0o000);
	try {
		const req: TaskRequest = { agent: "locked", task: "t" };
		const out = await withEnv(fakePiEnvFor(env), () => mod.runTask(opts(env, agent, req, 0, makeResolvedConfig())));
		assert.equal<TaskStatus>(out.status, "failed");
		assert.match(out.error ?? "", /cannot read tools directory/);
		assert.equal(capturesOf(env).length, 0);
	} finally {
		fs.chmodSync(toolsDir, 0o755);
	}
});
