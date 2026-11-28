import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { importSrc } from "../support/src.mjs";
import { mkTmpDir } from "../support/paths.mjs";
import { makeAgentDefinition, fakeInvocation, makeResolvedConfig, makeFakeCtx } from "../support/unit-harness.mjs";
import { MESSAGE_START, messageScript, makeDispatchEnv, withEnv, fakePiOverlay, loadExtension, spawnCount } from "../support/dispatch-harness.mjs";

const mod = await importSrc("dispatch.ts");

function errorEnd(text, errorMessage, stopReason = "error") {
	return `${JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason, errorMessage, content: text ? [{ type: "text", text }] : [] } })}\n`;
}

async function dispatch(env, params) {
	return withEnv(fakePiOverlay(env), async () => {
		const { state } = await loadExtension();
		const out = await state.tool.execute("c", params, undefined, undefined, makeFakeCtx({ cwd: env.project }));
		return { out, text: out.content[0].text };
	});
}

test("exit 0 with a provider errorMessage on the last assistant message is failed, not ok", async () => {
	const env = makeDispatchEnv("a1err", { script: messageScript({ chunks: [MESSAGE_START, errorEnd("", "401 invalid x-api-key")] }) });
	makeAgentDefinition(env.root, "plain", { tools: ["read"] });
	const r = await dispatch(env, { tasks: [{ agent: "plain", task: "t" }] });
	const res = r.out.details.results[0];
	assert.equal(res.exitCode, 0);
	assert.equal(res.status, "failed");
	assert.match(res.error, /invalid x-api-key/);
	assert.equal(r.out.isError, true);
	assert.match(r.text, /0\/1 ok/);
});

test("exit 0 with stopReason error and no errorMessage is failed", async () => {
	const env = makeDispatchEnv("a1err2", { script: messageScript({ chunks: [MESSAGE_START, errorEnd("", undefined)] }) });
	makeAgentDefinition(env.root, "plain", { tools: ["read"] });
	const r = await dispatch(env, { tasks: [{ agent: "plain", task: "t" }] });
	assert.equal(r.out.details.results[0].status, "failed");
});

test("an earlier errored turn followed by a clean final answer stays ok", async () => {
	const env = makeDispatchEnv("a1retry", {
		script: messageScript({ chunks: [MESSAGE_START, errorEnd("", "overloaded"), MESSAGE_START, errorEnd("final answer", undefined, "stop")] }),
	});
	makeAgentDefinition(env.root, "plain", { tools: ["read"] });
	const r = await dispatch(env, { tasks: [{ agent: "plain", task: "t" }] });
	assert.equal(r.out.details.results[0].status, "ok");
	assert.match(r.text, /final answer/);
});

test("a non-ConfigError thrown inside loadConfig still fails dispatch closed", async () => {
	const allowed = mkTmpDir("a1allow-");
	const env = makeDispatchEnv("a1cfg", { log: true, global: { cwdAllowlist: [allowed] } });
	makeAgentDefinition(env.root, "plain", { tools: ["read"] });
	const r = await withEnv({ HOME: path.join(env.project, "no-such-home") }, () => dispatch(env, { tasks: [{ agent: "plain", task: "t" }] }));
	assert.equal(r.out.isError, true);
	assert.match(r.text, /configuration is invalid, refusing to dispatch/);
	assert.match(r.text, /subagent\.json: .*ENOENT/);
	assert.equal(spawnCount(env.log), 0);
});

test("a per-agent outputCapBytes override caps only that agent's section", async () => {
	const big = "x".repeat(4000);
	const env = makeDispatchEnv("a1cap", { global: { agents: { small: { outputCapBytes: 500 } } }, script: messageScript({ chunks: [MESSAGE_START, errorEnd(big, undefined, "stop")] }) });
	makeAgentDefinition(env.root, "small", { tools: ["read"] });
	makeAgentDefinition(env.root, "large", { tools: ["read"] });
	const r = await dispatch(env, { tasks: [{ agent: "small", task: "t" }, { agent: "large", task: "t" }] });
	const [s1, s2] = r.text.split("\n\n---\n\n");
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
	makeAgentDefinition(env.root, "plain", { tools: ["read"] });
	const spawned = [];
	const original = childProcess.spawn;
	childProcess.spawn = function (command, args, ...rest) {
		if ([command, ...(args ?? [])].some((a) => String(a).includes("fake-pi"))) spawned.push(command);
		return original.call(this, command, args, ...rest);
	};
	syncBuiltinESMExports();
	const t0 = Date.now();
	let r;
	try {
		r = await dispatch(env, { tasks: [{ agent: "plain", task: "a" }, { agent: "plain", task: "b" }, { agent: "plain", task: "c" }] });
	} finally {
		childProcess.spawn = original;
		syncBuiltinESMExports();
	}
	assert.ok(Date.now() - t0 < 300 + 10000);
	const statuses = r.out.details.results.map((x) => x.status);
	assert.deepEqual(statuses, ["timeout:batchAbsoluteMs", "timeout:batchAbsoluteMs", "timeout:batchAbsoluteMs"]);
	assert.equal(spawned.length, 1);
	assert.ok(spawnCount(env.log) <= 1);
	assert.ok(!fs.readFileSync(env.log, "utf-8").includes(" end "));
	assert.match(r.out.details.results[1].error, /batch deadline had already expired/);
	assert.equal(r.out.details.results[0].error ?? "", "");
});

test("abort firing before the abort listener is attached is honoured via signal.aborted", async () => {
	const env = makeDispatchEnv("a1abort", { log: true, script: messageScript({ chunks: [MESSAGE_START, errorEnd("late", undefined, "stop")], hangMs: 5000 }) });
	const agent = makeAgentDefinition(env.root, "plain", { tools: ["read"] });
	const ac = new AbortController();
	const config = makeResolvedConfig();
	const skills = agent.skills;
	Object.defineProperty(agent, "skills", {
		get() {
			ac.abort();
			return skills;
		},
	});
	const req = { agent: "plain", task: "t" };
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
	assert.equal(result.status, "aborted");
	assert.ok(Date.now() - t0 < 4000);
	assert.ok(!fs.readFileSync(env.log, "utf-8").includes(" end "));
});
