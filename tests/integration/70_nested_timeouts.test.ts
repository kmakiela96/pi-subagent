import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import { agentDefinition, type AgentSpec } from "../support/agents.ts";
import { at } from "../support/at.ts";
import { capturesOf, dispatchOnce, makeDispatchEnv, spawnCountOf, withEnv, type DispatchEnv } from "../support/dispatch-harness.ts";
import { messageScript } from "../support/fake-pi-script.ts";
import { startCoordinator } from "../support/budget-fixture.ts";
import { DEFAULT_CONFIG, limitsFromConfig, type LoadedConfig } from "../../extensions/subagent/shared/config.ts";
import * as nesting from "../../extensions/subagent/shared/nesting.ts";
import { BudgetClient } from "../../extensions/subagent/process/budget-client.ts";
import { DEADLINE_WHILE_QUEUED } from "../../extensions/subagent/run/budget-access.ts";
import { DEADLINE_MARGIN_MS } from "../../extensions/subagent/policy/depth.ts";
import { MIN_TOOL_IDLE_FOR_NESTING_MS } from "../../extensions/subagent/policy/heartbeat.ts";
import type { SubagentJson } from "../support/config.ts";

const NESTER: AgentSpec = { tools: ["read", "subagent"], depth: 1 };

function build(agents: Readonly<Record<string, AgentSpec>>, global?: SubagentJson): DispatchEnv {
	const env = makeDispatchEnv("nt", { log: true, capture: "cap.jsonl", ...(global ? { global } : {}) });
	for (const [name, spec] of Object.entries(agents)) agentDefinition(env.root, name, { description: `${name} desc`, ...spec });
	return env;
}

function contextOf(c: { env: Readonly<Record<string, string>> }): nesting.NestingContext {
	const pid = Number(c.env["PI_SUBAGENT_PARENT_PID"]);
	const decoded = nesting.decodeNestingContext(c.env["PI_SUBAGENT_NESTING"] ?? "", { parentPid: pid, tag: c.env["PI_SUBAGENT_TAG"] });
	assert.ok(decoded.ok);
	return decoded.context;
}

function nestedEnv(handle: nesting.BudgetHandle, deadlineAt: number, toolIdleMs: number): Record<string, string> {
	const pid = process.ppid;
	const cfg: LoadedConfig = { base: DEFAULT_CONFIG, overrides: {}, sourcePath: null, forAgent: () => DEFAULT_CONFIG };
	const ctx: nesting.NestingContext = {
		version: 2,
		parentPid: pid,
		tag: "outer-tag",
		remainingDepth: 1,
		budget: { ...handle },
		deadlineAt,
		toolIdleMs,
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

test("top level: the child's context carries its idle limit and a deadline bounded by the tool absolute limit minus the margin", async () => {
	const env = build({ nester: NESTER }, { timeouts: { toolAbsoluteMs: 20_000, toolIdleMs: 9_000 } });
	const before = Date.now();
	const r = await dispatchOnce(env, { tasks: [{ agent: "nester", task: "t" }] });
	const after = Date.now();
	assert.equal(r.out.isError, false, r.text);
	const ctx = contextOf(at(capturesOf(env), 0));
	assert.equal(ctx.toolIdleMs, 9_000);
	const margin = Math.min(DEADLINE_MARGIN_MS, 2_000);
	assert.ok(ctx.deadlineAt >= before + 20_000 - margin && ctx.deadlineAt <= after + 20_000 - margin, `${ctx.deadlineAt}`);
});

test("top level: an agent override of the idle limit is what the child carries", async () => {
	const env = build({ nester: NESTER }, { agents: { nester: { timeouts: { toolIdleMs: 7_000 } } } });
	const r = await dispatchOnce(env, { tasks: [{ agent: "nester", task: "t" }] });
	assert.equal(r.out.isError, false, r.text);
	assert.equal(contextOf(at(capturesOf(env), 0)).toolIdleMs, 7_000);
});

test("top level: a dispatching agent whose idle limit is too small to heartbeat is refused without spawning", async () => {
	const env = build({ nester: NESTER }, { timeouts: { toolIdleMs: MIN_TOOL_IDLE_FOR_NESTING_MS - 1 } });
	const r = await dispatchOnce(env, { tasks: [{ agent: "nester", task: "t" }] });
	assert.equal(r.out.isError, true);
	assert.equal(at(r.details.results, 0).status, "failed");
	assert.match(r.text, /toolIdleMs is 1999, below the 2000 ms minimum/);
	assert.equal(spawnCountOf(env), 0);
});

const TINY = MIN_TOOL_IDLE_FOR_NESTING_MS - 1;

interface Seen {
	readonly beats: number;
	readonly onUpdate: (u: { details?: unknown }) => void;
}

function beatCounter(): Seen & { beats: number } {
	const seen = {
		beats: 0,
		onUpdate: (u: { details?: unknown }): void => {
			if (typeof u.details === "object" && u.details !== null && "kind" in u.details && u.details.kind === "heartbeat") seen.beats++;
		},
	};
	return seen;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function withCoordinator<T>(capacity: number, body: (handle: nesting.BudgetHandle) => Promise<T>): Promise<T> {
	const coordinator = await startCoordinator(capacity);
	try {
		return await body(coordinator.handle);
	} finally {
		coordinator.close();
	}
}

test("top level: a depth-0 agent with a tiny idle limit spawns normally", async () => {
	const env = build({ plain: { tools: ["read"] } }, { timeouts: { toolIdleMs: TINY } });
	const r = await dispatchOnce(env, { tasks: [{ agent: "plain", task: "t" }] });
	assert.equal(r.out.isError, false, r.text);
	assert.equal(spawnCountOf(env), 1);
});

test("top level: an agent that declares depth but does not hold the dispatcher is not refused for the idle limit", async () => {
	const env = build({ plain: { tools: ["read"], depth: 0 } }, { timeouts: { toolIdleMs: TINY } });
	const r = await dispatchOnce(env, { tasks: [{ agent: "plain", task: "t" }] });
	assert.doesNotMatch(r.text, /toolIdleMs is/);
	assert.equal(spawnCountOf(env), 1);
});

test("nested dispatcher: a child whose effective depth is 0 is not refused for a tiny idle limit, even if it declares the dispatcher", async () => {
	await withCoordinator(2, async (handle) => {
		const env = build({ nester: NESTER }, { timeouts: { toolIdleMs: TINY } });
		const r = await withEnv(nestedEnv(handle, Date.now() + 60_000, 2_000), () => dispatchOnce(env, { tasks: [{ agent: "nester", task: "t" }] }));
		assert.doesNotMatch(r.text, /toolIdleMs is/);
		assert.equal(spawnCountOf(env), 1);
	});
});

test("nested dispatcher: heartbeats flow while a child runs and none arrive after the dispatch ends", async () => {
	await withCoordinator(2, async (handle) => {
		const env = build({ leaf: { tools: ["read"] } });
		fs.writeFileSync(env.script, JSON.stringify(messageScript({ delayMsBetweenChunks: 700 })));
		const seen = beatCounter();
		const r = await withEnv(nestedEnv(handle, Date.now() + 60_000, 2_000), () => dispatchOnce(env, { tasks: [{ agent: "leaf", task: "t" }] }, {}, { onUpdate: seen.onUpdate }));
		assert.equal(r.out.isError, false, r.text);
		assert.ok(seen.beats >= 1, `heartbeats during the run: ${seen.beats}`);
		const atEnd = seen.beats;
		await sleep(1_100);
		assert.equal(seen.beats, atEnd);
	});
});

test("nested dispatcher: no heartbeat arrives after the dispatch is aborted", async () => {
	await withCoordinator(2, async (handle) => {
		const env = build({ leaf: { tools: ["read"] } });
		fs.writeFileSync(env.script, JSON.stringify(messageScript({ delayMsBetweenChunks: 5_000 })));
		const seen = beatCounter();
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 700);
		await withEnv(nestedEnv(handle, Date.now() + 60_000, 2_000), () =>
			dispatchOnce(env, { tasks: [{ agent: "leaf", task: "t" }] }, {}, { onUpdate: seen.onUpdate, signal: ac.signal }),
		);
		const atEnd = seen.beats;
		await sleep(1_100);
		assert.equal(seen.beats, atEnd);
	});
});

test("top level: a dispatch that is not nested emits no heartbeat however long it runs", async () => {
	const env = build({ leaf: { tools: ["read"] } }, { timeouts: { toolIdleMs: 2_000 } });
	fs.writeFileSync(env.script, JSON.stringify(messageScript({ delayMsBetweenChunks: 700 })));
	const seen = beatCounter();
	const r = await dispatchOnce(env, { tasks: [{ agent: "leaf", task: "t" }] }, {}, { onUpdate: seen.onUpdate });
	assert.equal(r.out.isError, false, r.text);
	assert.equal(seen.beats, 0);
});

test("nested dispatcher: a task queued on the budget heartbeats while it waits, is refused at the deadline without spawning, and leaks no slot", async () => {
	await withCoordinator(1, async (handle) => {
		const holder = await BudgetClient.connect(handle);
		try {
			const held = await holder.acquire("leaf");
			try {
				const env = build({ leaf: { tools: ["read"] } });
				const seen = beatCounter();
				const sizes = new Set<number>();
				const r = await withEnv(nestedEnv(handle, Date.now() + 1_600, 2_000), () =>
					dispatchOnce(env, { tasks: [{ agent: "leaf", task: "t" }] }, {}, {
						onUpdate: (u) => {
							seen.onUpdate(u);
							if (u.details !== undefined && typeof u.details === "object" && u.details !== null && "kind" in u.details) sizes.add(JSON.stringify(u).length);
						},
					}),
				);
				const res = at(r.details.results, 0);
				assert.equal(res.status, "timeout:batchAbsoluteMs");
				assert.equal(res.error, DEADLINE_WHILE_QUEUED);
				assert.equal(spawnCountOf(env), 0);
				assert.ok(seen.beats >= 2, `expected heartbeats while queued, got ${seen.beats}`);
				assert.equal(sizes.size, 1);
				assert.ok([...sizes][0]! < 200);
			} finally {
				held.release();
			}
			const next = await holder.acquire("leaf", AbortSignal.timeout(5_000));
			next.release();
		} finally {
			holder.close();
		}
	});
});
