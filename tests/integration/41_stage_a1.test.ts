import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { importSrc, SRC_FILES } from "../support/src.ts";
import { mkTmpDir } from "../support/paths.ts";
import { agentDefinition } from "../support/agents.ts";
import { at } from "../support/at.ts";
import { fakeInvocation, makeResolvedConfig } from "../support/unit-harness.ts";
import { ev } from "../support/fake-pi-script.ts";
import { MESSAGE_START, messageScript, makeDispatchEnv, withEnv, fakePiOverlay, dispatchOnce, spawnCount, type DispatchOnceResult } from "../support/dispatch-harness.ts";
import type { ChildMessage, TaskRequest, TaskStatus } from "../support/types.ts";

const mod = await importSrc<typeof import("../../extensions/subagent/dispatch.ts")>(SRC_FILES.DISPATCH);

function errorEnd(text: string, errorMessage: string | undefined, stopReason = "error"): string {
	const extra: Partial<ChildMessage> = { stopReason, errorMessage, content: text ? [{ type: "text", text }] : [] };
	return ev.messageEnd(text, extra);
}

test("exit 0 with a provider errorMessage on the last assistant message is failed, not ok", async () => {
	const env = makeDispatchEnv("a1err", { script: messageScript({ chunks: [MESSAGE_START, errorEnd("", "401 invalid x-api-key")] }) });
	agentDefinition(env.root, "plain", { tools: ["read"] });
	const r = await dispatchOnce(env, { tasks: [{ agent: "plain", task: "t" }] });
	const res = at(r.details.results, 0);
	assert.equal(res.exitCode, 0);
	assert.equal<TaskStatus>(res.status, "failed");
	assert.match(res.error ?? "", /invalid x-api-key/);
	assert.equal(r.out.isError, true);
	assert.match(r.text, /0\/1 ok/);
});

test("exit 0 with stopReason error and no errorMessage is failed", async () => {
	const env = makeDispatchEnv("a1err2", { script: messageScript({ chunks: [MESSAGE_START, errorEnd("", undefined)] }) });
	agentDefinition(env.root, "plain", { tools: ["read"] });
	const r = await dispatchOnce(env, { tasks: [{ agent: "plain", task: "t" }] });
	assert.equal<TaskStatus>(at(r.details.results, 0).status, "failed");
});

test("an earlier errored turn followed by a clean final answer stays ok", async () => {
	const env = makeDispatchEnv("a1retry", {
		script: messageScript({ chunks: [MESSAGE_START, errorEnd("", "overloaded"), MESSAGE_START, errorEnd("final answer", undefined, "stop")] }),
	});
	agentDefinition(env.root, "plain", { tools: ["read"] });
	const r = await dispatchOnce(env, { tasks: [{ agent: "plain", task: "t" }] });
	assert.equal<TaskStatus>(at(r.details.results, 0).status, "ok");
	assert.match(r.text, /final answer/);
});

test("a non-ConfigError thrown inside loadConfig still fails dispatch closed", async () => {
	const allowed = mkTmpDir("a1allow-");
	const env = makeDispatchEnv("a1cfg", { log: true, global: { cwdAllowlist: [allowed] } });
	agentDefinition(env.root, "plain", { tools: ["read"] });
	const r = await withEnv({ HOME: path.join(env.project, "no-such-home") }, () => dispatchOnce(env, { tasks: [{ agent: "plain", task: "t" }] }));
	assert.equal(r.out.isError, true);
	assert.match(r.text, /configuration is invalid, refusing to dispatch/);
	assert.match(r.text, /subagent\.json: .*ENOENT/);
	assert.ok(env.log);
	assert.equal(spawnCount(env.log), 0);
});

test("a per-agent outputCapBytes override caps only that agent's section", async () => {
	const big = "x".repeat(4000);
	const env = makeDispatchEnv("a1cap", { global: { agents: { small: { outputCapBytes: 500 } } }, script: messageScript({ chunks: [MESSAGE_START, errorEnd(big, undefined, "stop")] }) });
	agentDefinition(env.root, "small", { tools: ["read"] });
	agentDefinition(env.root, "large", { tools: ["read"] });
	const r = await dispatchOnce(env, { tasks: [{ agent: "small", task: "t" }, { agent: "large", task: "t" }] });
	const [s1, s2] = r.text.split("\n\n---\n\n");
	assert.ok(s1 !== undefined && s2 !== undefined);
	assert.match(s1, /small/);
	assert.match(s1, /output truncated/);
	assert.ok(Buffer.byteLength(s1) < 1500);
	assert.match(s2, /large/);
	assert.doesNotMatch(s2, /output truncated/);
	assert.ok(s2.includes(big));
});

test("batch deadline: the running task and every not-yet-dequeued task report timeout:batchAbsoluteMs", async () => {
	const env = makeDispatchEnv("a1batch", {
		log: true,
		global: { maxConcurrency: 1, timeouts: { batchAbsoluteMs: 300 } },
		script: { chunks: [MESSAGE_START, "", "", ""], delayMsBetweenChunks: 30000, exitCode: 0 },
	});
	agentDefinition(env.root, "plain", { tools: ["read"] });
	const spawned: string[] = [];
	const original = childProcess.spawn;
	const interceptingSpawn = (...callArgs: Parameters<typeof childProcess.spawn>): childProcess.ChildProcess => {
		const [command, args] = callArgs;
		if ([command, ...(Array.isArray(args) ? args : [])].some((a) => String(a).includes("fake-pi"))) spawned.push(command);
		return original(...callArgs);
	};
	Reflect.set(childProcess, "spawn", interceptingSpawn);
	syncBuiltinESMExports();
	const t0 = Date.now();
	let r: DispatchOnceResult;
	try {
		r = await dispatchOnce(env, { tasks: [{ agent: "plain", task: "a" }, { agent: "plain", task: "b" }, { agent: "plain", task: "c" }] });
	} finally {
		Reflect.set(childProcess, "spawn", original);
		syncBuiltinESMExports();
	}
	assert.equal(childProcess.spawn, original);
	assert.ok(Date.now() - t0 < 300 + 10000);
	const statuses = r.details.results.map((x) => x.status);
	assert.deepEqual<readonly TaskStatus[]>(statuses, ["timeout:batchAbsoluteMs", "timeout:batchAbsoluteMs", "timeout:batchAbsoluteMs"]);
	assert.equal(spawned.length, 1);
	assert.ok(env.log);
	assert.ok(spawnCount(env.log) <= 1);
	assert.ok(!fs.readFileSync(env.log, "utf-8").includes(" end "));
	assert.match(at(r.details.results, 1).error ?? "", /batch deadline had already expired/);
	assert.equal(at(r.details.results, 0).error ?? "", "");
});

test("abort firing before the abort listener is attached is honoured via signal.aborted", async () => {
	const env = makeDispatchEnv("a1abort", { log: true, script: messageScript({ chunks: [MESSAGE_START, errorEnd("late", undefined, "stop")], hangMs: 5000 }) });
	const agent = agentDefinition(env.root, "plain", { tools: ["read"] });
	const ac = new AbortController();
	const config = makeResolvedConfig();
	const skills = agent.skills;
	Object.defineProperty(agent, "skills", {
		get() {
			ac.abort();
			return skills;
		},
	});
	const req: TaskRequest = { agent: "plain", task: "t" };
	const t0 = Date.now();
	const result = await withEnv(fakePiOverlay(env), () =>
		mod.runTask({
			invocation: fakeInvocation(),
			agent,
			request: req,
			index: 0,
			parentCwd: env.project,
			agentDir: env.agentDir,
			config,
			signal: ac.signal,
			result: mod.newRunningResult(0, req),
			validatedTemplateTools: [],
		}),
	);
	assert.equal(ac.signal.aborted, true);
	assert.equal<TaskStatus>(result.status, "aborted");
	assert.ok(Date.now() - t0 < 4000);
	assert.ok(env.log);
	assert.ok(!fs.readFileSync(env.log, "utf-8").includes(" end "));
});
