import test from "node:test";
import assert from "node:assert/strict";
import { agentDefinition } from "../support/agents.ts";
import { dispatchOnce, makeDispatchEnv, messageScript } from "../support/dispatch-harness.ts";
import { ev, MESSAGE_START, type FakePiScript } from "../support/fake-pi-script.ts";
import { at } from "../support/at.ts";
import { mkTmpDir } from "../support/paths.ts";
import { importSrc, SRC_FILES } from "../support/src.ts";
import type { SubagentJson } from "../support/config.ts";
import { fakePiScriptEnv, makeResolvedConfig } from "../support/unit-harness.ts";
import { withEnv, type DispatchOnceExtras } from "../support/dispatch-harness.ts";
import type { PiInvocation, TaskRequest, TaskResult } from "../support/types.ts";

const { runTask, newRunningResult } = await importSrc<typeof import("../../extensions/subagent/dispatch.ts")>(SRC_FILES.DISPATCH);

const NO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };

function use(input: number | string | null, cost: number, turns = 1, extra: object = {}): object {
	return { ...NO_USAGE, input, cost, turns, ...extra };
}

function heartbeat(usage: object, callId: string): string {
	const details = { kind: "heartbeat", version: 1, usage };
	return `${JSON.stringify({ type: "tool_execution_update", toolCallId: callId, toolName: "subagent", partialResult: { content: [], details } })}\n`;
}

function finalCall(usages: readonly object[], callId: string): string {
	return ev.toolEnd("subagent", { content: [{ type: "text", text: "x" }], details: { results: usages.map((usage) => ({ usage })) } }, false, callId);
}

function ownTurn(input: number, cost: number): string {
	return ev.messageEnd("done", { usage: { input, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: input, cost: { total: cost } } });
}

async function run(script: FakePiScript, extras: DispatchOnceExtras = {}, global?: SubagentJson) {
	const env = makeDispatchEnv("ur", { script, ...(global ? { global } : {}) });
	agentDefinition(env.root, "w", { description: "w", tools: ["read"] });
	return dispatchOnce(env, { tasks: [{ agent: "w", task: "t" }] }, {}, extras);
}

async function runDirect(invocation: PiInvocation): Promise<TaskResult> {
	const projectDir = mkTmpDir("ur-project-");
	const root = mkTmpDir("ur-agents-");
	const def = agentDefinition(root, "d", { tools: [] });
	const request: TaskRequest = { agent: "d", task: "t" };
	return withEnv(fakePiScriptEnv(messageScript({ chunks: ownBody, hangMs: 300 })), () =>
		runTask({ invocation, agent: def, request, index: 0, parentCwd: projectDir, agentDir: root, config: makeResolvedConfig(), signal: undefined, result: newRunningResult(0, request) }),
	);
}

test("roll-up: a child's usage is its own plus the final results of its direct children (which include their descendants)", async () => {
	const r = await run({
		chunks: [MESSAGE_START, ev.toolStart("subagent", {}, "c1"), finalCall([use(100, 0.5, 2), use(10, 0.25, 1)], "c1"), ownTurn(7, 0.125)],
		exitCode: 0,
	});
	const u = at(r.details.results, 0).usage;
	assert.equal(u.input, 117);
	assert.equal(u.cost, 0.875);
	assert.equal(u.turns, 4);
	assert.ok(!u.incomplete);
	assert.ok(!r.text.includes("incomplete"));
});

test("top level sees one figure per task and no per-descendant breakdown", async () => {
	const r = await run({
		chunks: [MESSAGE_START, ev.toolStart("subagent", {}, "c1"), finalCall([use(5, 1), use(6, 2)], "c1"), ev.messageEnd("done")],
		exitCode: 0,
	});
	assert.equal(r.details.results.length, 1);
	const task = at(r.details.results, 0);
	assert.equal(task.usage.input, 11);
	assert.equal(task.usage.cost, 3);
	assert.deepEqual(Object.keys(r.details).sort(), ["agentScope", "configPath", "projectAgentsDir", "results"]);
	assert.ok(!("results" in task));
});

test("parent keeps the last heartbeat value; a child that dies mid-call is flagged incomplete", async () => {
	const r = await run({
		chunks: [MESSAGE_START, ev.toolStart("subagent", {}, "c1"), heartbeat(use(10, 1), "c1"), heartbeat(use(40, 4), "c1")],
		exitCode: 137,
	});
	const u = at(r.details.results, 0).usage;
	assert.equal(u.input, 40);
	assert.equal(u.cost, 4);
	assert.equal(u.incomplete, true);
	assert.ok(r.text.includes("incomplete"));
});

test("a heartbeat value is replaced by the final result when the call ends", async () => {
	const r = await run({
		chunks: [MESSAGE_START, ev.toolStart("subagent", {}, "c1"), heartbeat(use(40, 4), "c1"), finalCall([use(55, 5)], "c1"), ev.messageEnd("done")],
		exitCode: 0,
	});
	const u = at(r.details.results, 0).usage;
	assert.equal(u.input, 55);
	assert.ok(!u.incomplete);
});

test("incompleteness reported by a descendant propagates up even when the child ends normally", async () => {
	const r = await run({
		chunks: [MESSAGE_START, ev.toolStart("subagent", {}, "c1"), finalCall([use(5, 1, 1, { incomplete: true })], "c1"), ev.messageEnd("done")],
		exitCode: 0,
	});
	assert.equal(at(r.details.results, 0).usage.incomplete, true);
});

const ownBody = [MESSAGE_START, ownTurn(3, 0.1)];

test("abnormal ends flag incomplete; a failed status after a clean exit does not", async () => {
	const ac = new AbortController();
	setTimeout(() => ac.abort(), 1200);
	const rows: Array<[string, () => Promise<TaskResult>, boolean]> = [
		["kill", async () => at((await run({ chunks: ownBody, exitCode: 137 })).details.results, 0), true],
		["load failure", async () => at((await run({ chunks: [], exitCode: 1 })).details.results, 0), true],
		["abort", async () => at((await run({ chunks: ownBody, hangMs: 5000 }, { signal: ac.signal })).details.results, 0), true],
		["spawn error", () => runDirect({ command: "/nonexistent/no-such-binary", prefixArgs: [], description: "broken" }), true],
		["batch timeout", async () => at((await run({ chunks: ownBody, hangMs: 5000 }, {}, { timeouts: { batchAbsoluteMs: 1200 } })).details.results, 0), true],
		["runTask throws", () => runDirect({ command: "bad\0command", prefixArgs: [], description: "bad" }), true],
		["clean exit", async () => at((await run({ chunks: ownBody, exitCode: 0 })).details.results, 0), false],
		["failed status with exit 0", async () => at((await run({ chunks: [MESSAGE_START, ev.messageEnd("x", { stopReason: "error", errorMessage: "boom" })], exitCode: 0 })).details.results, 0), false],
	];
	for (const [name, go, expected] of rows) {
		const res = await go();
		assert.equal(res.usage.incomplete === true, expected, `${name}: status ${res.status}`);
	}
});

test("a result with failed status and exit 0 really is a failed status", async () => {
	const r = await run({ chunks: [MESSAGE_START, ev.messageEnd("x", { stopReason: "error", errorMessage: "boom" })], exitCode: 0 });
	assert.equal(at(r.details.results, 0).status, "failed");
});

const BAD_CASES: Array<[string, readonly string[], number]> = [
	["null (NaN on the wire)", [finalCall([use(5, 1), use(null, 1)], "c1")], 5],
	["negative", [finalCall([use(5, 1), use(-7, 1)], "c1")], 5],
	["1e308", [finalCall([use(5, 1), use(1e308, 1)], "c1")], 5],
	["string number", [finalCall([use(5, 1), use("9", 1)], "c1")], 5],
	["missing usage", [ev.toolEnd("subagent", { content: [], details: { results: [{ usage: use(5, 1) }, {}] } }, false, "c1")], 5],
	["missing details on end", [ev.toolEnd("subagent", { content: [] }, false, "c1")], 0],
	["non-array results", [ev.toolEnd("subagent", { content: [], details: { results: "x" } }, false, "c1")], 0],
];

test("malformed child details contribute nothing, never poison the total and flag incomplete", async () => {
	for (const [name, chunks, input] of BAD_CASES) {
		const r = await run({ chunks: [MESSAGE_START, ev.toolStart("subagent", {}, "c1"), ...chunks, ev.messageEnd("done")], exitCode: 0 });
		const u = at(r.details.results, 0).usage;
		assert.equal(u.input, input, name);
		assert.ok(Number.isFinite(u.cost), name);
		assert.equal(u.incomplete, true, name);
	}
});

test("a dispatch call that errors without details keeps its last heartbeat value and is flagged incomplete", async () => {
	const r = await run({
		chunks: [MESSAGE_START, ev.toolStart("subagent", {}, "c1"), heartbeat(use(40, 4), "c1"), ev.toolEnd("subagent", { content: [] }, true, "c1"), ev.messageEnd("done")],
		exitCode: 0,
	});
	const u = at(r.details.results, 0).usage;
	assert.equal(u.input, 40);
	assert.equal(u.incomplete, true);
});

test("a call that is lost while the child still exits 0 is flagged incomplete", async () => {
	const r = await run({ chunks: [MESSAGE_START, ev.toolStart("subagent", {}, "c1"), heartbeat(use(10, 1), "c1"), ev.messageEnd("done")], exitCode: 0 });
	assert.equal(at(r.details.results, 0).status, "ok");
	assert.equal(at(r.details.results, 0).usage.incomplete, true);
});

test("concurrent nested calls are summed per call id: one final, one heartbeat only", async () => {
	const r = await run({
		chunks: [
			MESSAGE_START,
			ev.toolStart("subagent", {}, "c1"),
			ev.toolStart("subagent", {}, "c2"),
			heartbeat(use(1, 0.1), "c1"),
			heartbeat(use(40, 0.2), "c2"),
			finalCall([use(100, 0.1)], "c1"),
			ev.messageEnd("done"),
		],
		exitCode: 0,
	});
	const u = at(r.details.results, 0).usage;
	assert.equal(u.input, 140);
	assert.ok(Math.abs(u.cost - 0.3) < 1e-9);
	assert.equal(u.incomplete, true);
});

test("a nested call without a tool call id is counted and flagged incomplete", async () => {
	const noId = `${JSON.stringify({ type: "tool_execution_end", toolName: "subagent", isError: false, result: { content: [], details: { results: [{ usage: use(9, 1) }] } } })}\n`;
	const r = await run({ chunks: [MESSAGE_START, noId, ev.messageEnd("done")], exitCode: 0 });
	const u = at(r.details.results, 0).usage;
	assert.equal(u.input, 9);
	assert.equal(u.incomplete, true);
});

test("non-dyadic costs add up within a tolerance", async () => {
	const r = await run({ chunks: [MESSAGE_START, ev.toolStart("subagent", {}, "c1"), finalCall([use(1, 0.1), use(1, 0.2)], "c1"), ownTurn(1, 0.3)], exitCode: 0 });
	assert.ok(Math.abs(at(r.details.results, 0).usage.cost - 0.6) < 1e-9);
});

test("context size is the child's own, never a descendant's", async () => {
	const r = await run({
		chunks: [MESSAGE_START, ev.toolStart("subagent", {}, "c1"), finalCall([use(5, 1, 1, { contextTokens: 999_999 })], "c1"), ownTurn(7, 0.1)],
		exitCode: 0,
	});
	assert.equal(at(r.details.results, 0).usage.contextTokens, 7);
});

test("non-dispatcher tool results never add to usage", async () => {
	const r = await run({
		chunks: [MESSAGE_START, ev.toolStart("read", {}, "c1"), ev.toolEnd("read", { content: [], details: { results: [{ usage: use(999, 9) }] } }, false, "c1"), ev.messageEnd("done")],
		exitCode: 0,
	});
	assert.equal(at(r.details.results, 0).usage.input, 0);
});
