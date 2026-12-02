import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import { agentDefinition, type AgentSpec } from "../support/agents.ts";
import { startCoordinator, until } from "../support/budget-fixture.ts";
import { defaultBudgetOwner } from "../../extensions/subagent/process/budget-owner.ts";
import type { BudgetCoordinator } from "../../extensions/subagent/process/budget-coordinator.ts";
import { capturesOf, dispatchOnce, type DispatchEnv, makeDispatchEnv, MESSAGE_START, messageEnd, messageScript, spawnCountOf, withEnv } from "../support/dispatch-harness.ts";
import type { FakePiScript } from "../support/fake-pi-script.ts";
import type { SubagentJson } from "../support/config.ts";
import { DEFAULT_CONFIG, limitsFromConfig, type LoadedConfig } from "../../extensions/subagent/shared/config.ts";
import * as nesting from "../../extensions/subagent/shared/nesting.ts";

const NESTER: AgentSpec = { tools: ["read", "subagent"], depth: 1 };
const LEAF: AgentSpec = { tools: ["read"] };

test.beforeEach(() => defaultBudgetOwner.shutdown());
test.after(() => defaultBudgetOwner.shutdown());

function build(global: SubagentJson, script: FakePiScript, opts: { nester?: boolean } = {}): DispatchEnv {
	const env = makeDispatchEnv("bde", { log: true, capture: "cap.jsonl", global, script });
	agentDefinition(env.root, "leaf", { description: "leaf", ...LEAF });
	if (opts.nester !== false) agentDefinition(env.root, "nester", { description: "nester", ...NESTER });
	return env;
}

function coordinatorFor(global: { maxLiveSessions: number; leafReserve: number }): Promise<BudgetCoordinator> {
	return defaultBudgetOwner.get({ capacity: global.maxLiveSessions, leafReserve: global.leafReserve });
}

interface Span {
	readonly start: number;
	readonly end: number;
}

function spans(env: DispatchEnv): Span[] {
	const starts = new Map<string, number>();
	const out: Span[] = [];
	for (const l of fs.readFileSync(env.log ?? "", "utf8").split("\n").filter(Boolean)) {
		const [pid, phase, ts] = l.split(" ");
		if (phase === "start") starts.set(pid, Number(ts));
		if (phase === "end") out.push({ start: starts.get(pid) ?? 0, end: Number(ts) });
	}
	return out.sort((a, b) => a.start - b.start);
}

function peak(list: readonly Span[]): number {
	return Math.max(...list.map((a) => list.filter((b) => b.start <= a.start && b.end > a.start).length));
}

interface Gauge {
	readonly maxHeld: () => number;
	readonly maxWaiting: () => number;
	stop(): void;
}

function gauge(c: BudgetCoordinator): Gauge {
	let held = 0;
	let waiting = 0;
	const timer = setInterval(() => {
		held = Math.max(held, c.held);
		waiting = Math.max(waiting, c.waiting);
	}, 2);
	return { maxHeld: () => held, maxWaiting: () => waiting, stop: () => clearInterval(timer) };
}

const SLOW = messageScript({ chunks: [MESSAGE_START, messageEnd()], delayMsBetweenChunks: 250 });
const tasks = (n: number, agent = "leaf") => Array.from({ length: n }, (_, i) => ({ agent, task: `t${i}` }));

test("engaged: tasks wait for slots, all start and complete, and live sessions peak exactly at the cap", async () => {
	const sizing = { maxLiveSessions: 2, leafReserve: 1 };
	const env = build({ ...sizing, maxConcurrency: 6, maxTasks: 6 }, SLOW);
	const coordinator = await coordinatorFor(sizing);
	const g = gauge(coordinator);
	try {
		const r = await dispatchOnce(env, { tasks: tasks(5) });
		assert.equal(r.out.isError, false, r.text);
		assert.deepEqual(r.details.results.map((x) => x.status), ["ok", "ok", "ok", "ok", "ok"]);
	} finally {
		g.stop();
	}
	assert.equal(spawnCountOf(env), 5);
	assert.equal(g.maxHeld(), 2);
	assert.equal(g.maxWaiting(), 3);
	assert.equal(peak(spans(env)), 2);
	await until(() => coordinator.held === 0 && coordinator.waiting === 0, "everything released");
});

test("engaged: dispatcher-class children fill capacity minus reserve, a leaf still runs through the reserve and the batch completes", async () => {
	const sizing = { maxLiveSessions: 3, leafReserve: 1 };
	const hold = messageScript({ chunks: [MESSAGE_START, messageEnd()], hangMs: 700, delayMsBetweenChunks: 0 });
	const env = build({ ...sizing, maxConcurrency: 4, maxTasks: 4 }, hold);
	const coordinator = await coordinatorFor(sizing);
	const g = gauge(coordinator);
	let r;
	try {
		r = await dispatchOnce(env, { tasks: [...tasks(3, "nester"), ...tasks(1, "leaf")] });
	} finally {
		g.stop();
	}
	assert.equal(r.out.isError, false, r.text);
	assert.deepEqual(r.details.results.map((x) => x.status), ["ok", "ok", "ok", "ok"]);
	const order = capturesOf(env).map((c) => (c.argv.includes("read,subagent") ? "nester" : "leaf"));
	assert.deepEqual(order.slice(0, 3).sort(), ["leaf", "nester", "nester"]);
	assert.equal(order[3], "nester");
	const list = spans(env);
	assert.equal(list.length, 4);
	const firstEnd = Math.min(...list.slice(0, 3).map((x) => x.end));
	assert.ok(list[2].start < firstEnd, "the leaf ran together with both dispatchers");
	assert.ok(list[3].start >= firstEnd, "the third dispatcher waited for a dispatcher slot");
	assert.equal(g.maxHeld(), 3);
	await until(() => coordinator.held === 0 && coordinator.waiting === 0, "everything released");
});

test("engaged: a child that exits normally releases its slot after the run", async () => {
	const sizing = { maxLiveSessions: 1, leafReserve: 0 };
	const env = build(sizing, messageScript());
	const coordinator = await coordinatorFor(sizing);
	const r = await dispatchOnce(env, { tasks: tasks(2) });
	assert.deepEqual(r.details.results.map((x) => x.status), ["ok", "ok"]);
	assert.equal(spawnCountOf(env), 2);
	assert.equal(coordinator.held, 0);
	assert.equal(coordinator.waiting, 0);
});

test("engaged: a child that crashes releases its slot after the run", async () => {
	const sizing = { maxLiveSessions: 1, leafReserve: 0 };
	const env = build(sizing, messageScript({ exitCode: 3 }));
	const coordinator = await coordinatorFor(sizing);
	const r = await dispatchOnce(env, { tasks: tasks(2) });
	assert.deepEqual(r.details.results.map((x) => x.status), ["failed", "failed"]);
	assert.equal(spawnCountOf(env), 2);
	assert.equal(coordinator.held, 0);
	assert.equal(coordinator.waiting, 0);
});

test("engaged: a child that cannot be spawned releases its slot after the run", async () => {
	const sizing = { maxLiveSessions: 1, leafReserve: 0 };
	const env = build(sizing, messageScript());
	const coordinator = await coordinatorFor(sizing);
	const r = await dispatchOnce(env, { tasks: tasks(2) }, {}, { overlay: { PI_SUBAGENT_PI_BIN: "/nonexistent/pi-binary" } });
	assert.deepEqual(r.details.results.map((x) => x.status), ["failed", "failed"]);
	assert.equal(spawnCountOf(env), 0);
	assert.equal(coordinator.held, 0);
	assert.equal(coordinator.waiting, 0);
});

test("engaged: an abort frees the running slot and cancels the queued waits without leaking either", async () => {
	const sizing = { maxLiveSessions: 1, leafReserve: 0 };
	const env = build(sizing, messageScript({ chunks: [MESSAGE_START], hangMs: 60_000 }));
	const coordinator = await coordinatorFor(sizing);
	const ac = new AbortController();
	const run = dispatchOnce(env, { tasks: tasks(3) }, {}, { signal: ac.signal });
	await until(() => coordinator.held === 1 && coordinator.waiting === 2 && spawnCountOf(env) === 1, "one running, two queued");
	ac.abort();
	const r = await run;
	assert.equal(r.details.results.length, 3);
	assert.ok(r.details.results.every((x) => x.status === "aborted"));
	assert.equal(spawnCountOf(env), 1);
	await until(() => coordinator.held === 0 && coordinator.waiting === 0, "everything released");
});

test("engaged: a task's watchdog clock starts at its grant, so a long wait is not an idle timeout", async () => {
	const idleMs = 1500;
	const sizing = { maxLiveSessions: 1, leafReserve: 0 };
	const env = build({ ...sizing, timeouts: { idleMs } }, messageScript({ chunks: [MESSAGE_START, "", messageEnd()], delayMsBetweenChunks: 200 }));
	const r = await dispatchOnce(env, { tasks: tasks(4) });
	const statuses = r.details.results.map((x) => x.status);
	assert.deepEqual(statuses, ["ok", "ok", "ok", "ok"]);
	assert.ok(statuses.every((s) => !s.startsWith("timeout")));
	const list = spans(env);
	const queuedMs = list[list.length - 1].start - list[0].start;
	assert.ok(queuedMs > idleMs, `last task waited ${queuedMs}ms`);
});

function nestedEnv(coordinator: BudgetCoordinator): Record<string, string> {
	const pid = process.ppid;
	const cfg: LoadedConfig = { base: DEFAULT_CONFIG, overrides: {}, sourcePath: null, forAgent: () => DEFAULT_CONFIG };
	const ctx: nesting.NestingContext = {
		version: 2,
		parentPid: pid,
		tag: "outer-tag",
		remainingDepth: 1,
		budget: { ...coordinator.handle },
		deadlineAt: Date.now() + 600_000,
		toolIdleMs: 60_000,
		containmentRoot: fs.realpathSync(os.tmpdir()),
		restrictedByAllowlist: false,
		trusted: false,
		profile: { tools: ["read", "subagent"], blockedSets: {}, cliConfigs: {}, skills: [], extensions: [], model: null },
		limits: limitsFromConfig(cfg),
	};
	return {
		PI_SUBAGENT_PARENT_PID: String(pid),
		PI_SUBAGENT_TAG: "outer-tag",
		PI_SUBAGENT_TEMP_DIR: "/nonexistent/outer-temp",
		PI_SUBAGENT_NESTING: nesting.encodeNestingContext(ctx),
	};
}

test("engagement table: one reason per row decides whether a coordinator and the cap apply", async () => {
	const rows: { why: string; global: SubagentJson; nester: boolean; nested: boolean; engaged: boolean }[] = [
		{ why: "no agent can dispatch", global: { maxLiveSessions: 1, leafReserve: 0, maxConcurrency: 3 }, nester: false, nested: false, engaged: false },
		{ why: "maxDepth 0 disables it although an agent declares depth", global: { maxDepth: 0, maxLiveSessions: 1, leafReserve: 0, maxConcurrency: 3 }, nester: true, nested: false, engaged: false },
		{ why: "a depth-1 agent exists at the top level", global: { maxLiveSessions: 1, leafReserve: 0, maxConcurrency: 3 }, nester: true, nested: false, engaged: true },
		{ why: "the dispatcher is itself nested", global: { maxConcurrency: 3 }, nester: false, nested: true, engaged: true },
	];
	for (const row of rows) {
		await defaultBudgetOwner.shutdown();
		const env = build(row.global, SLOW, { nester: row.nester });
		if (row.nested) {
			const shared = await startCoordinator(1);
			const g = gauge(shared);
			const r = await withEnv(nestedEnv(shared), () => dispatchOnce(env, { tasks: tasks(3) }));
			g.stop();
			assert.equal(r.out.isError, false, `${row.why}: ${r.text}`);
			assert.equal(defaultBudgetOwner.isStarted, false, row.why);
			assert.equal(g.maxHeld(), 1, row.why);
			assert.equal(peak(spans(env)), 1, row.why);
			continue;
		}
		const r = await dispatchOnce(env, { tasks: tasks(3) });
		assert.equal(r.out.isError, false, `${row.why}: ${r.text}`);
		assert.equal(r.details.results.length, 3, row.why);
		assert.equal(defaultBudgetOwner.isStarted, row.engaged, row.why);
		assert.equal(peak(spans(env)), row.engaged ? 1 : 3, row.why);
	}
});

test("engagement is decided per dispatch: a depth-1 agent that appears later turns the cap on from then on", async () => {
	const sizing = { maxLiveSessions: 1, leafReserve: 0 };
	const global = { ...sizing, maxConcurrency: 3 };
	const env = build(global, SLOW, { nester: false });
	const first = await dispatchOnce(env, { tasks: tasks(3) });
	assert.equal(first.out.isError, false, first.text);
	assert.equal(defaultBudgetOwner.isStarted, false);
	assert.equal(peak(spans(env)), 3);
	agentDefinition(env.root, "nester", { description: "nester", ...NESTER });
	const second = await dispatchOnce(env, { tasks: tasks(3) });
	assert.equal(second.out.isError, false, second.text);
	assert.equal(defaultBudgetOwner.isStarted, true);
	const coordinator = await coordinatorFor(sizing);
	assert.equal(coordinator.held, 0);
	const later = spans(env).slice(3);
	assert.equal(later.length, 3);
	assert.equal(peak(later), 1);
});
