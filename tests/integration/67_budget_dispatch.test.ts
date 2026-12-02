import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { agentDefinition, type AgentSpec } from "../support/agents.ts";
import { at } from "../support/at.ts";
import { startCoordinator, until } from "../support/budget-fixture.ts";
import { capturesOf, dispatchOnce, type DispatchOnceResult, makeDispatchEnv, MESSAGE_START, messageScript, withEnv, type DispatchEnv } from "../support/dispatch-harness.ts";
import { defaultBudgetOwner } from "../../extensions/subagent/process/budget-owner.ts";
import { DEFAULT_CONFIG, limitsFromConfig, type LoadedConfig } from "../../extensions/subagent/shared/config.ts";
import * as nesting from "../../extensions/subagent/shared/nesting.ts";
import type { BudgetHandle } from "../../extensions/subagent/shared/nesting.ts";

const NESTER: AgentSpec = { tools: ["read", "subagent"], depth: 1 };
const HANG = messageScript({ chunks: [MESSAGE_START], hangMs: 60_000 });

test.after(() => defaultBudgetOwner.shutdown());

function build(agents: Readonly<Record<string, AgentSpec>>, script = messageScript()): DispatchEnv {
	const env = makeDispatchEnv("bd", { log: true, capture: "cap.jsonl", script });
	for (const [name, spec] of Object.entries(agents)) agentDefinition(env.root, name, { description: `${name} desc`, ...spec });
	return env;
}

function handleOf(c: { env: Readonly<Record<string, string>> }): BudgetHandle {
	const pid = Number(c.env["PI_SUBAGENT_PARENT_PID"]);
	const decoded = nesting.decodeNestingContext(c.env["PI_SUBAGENT_NESTING"] ?? "", { parentPid: pid, tag: c.env["PI_SUBAGENT_TAG"] });
	assert.ok(decoded.ok);
	assert.ok(decoded.context.budget);
	return { ...decoded.context.budget };
}

function nestedEnv(budget: BudgetHandle | null, deadlineAt: number = Date.now() + 600_000): Record<string, string> {
	const pid = process.ppid;
	const cfg: LoadedConfig = { base: DEFAULT_CONFIG, overrides: {}, sourcePath: null, forAgent: () => DEFAULT_CONFIG };
	const ctx: nesting.NestingContext = {
		version: 2,
		parentPid: pid,
		tag: "outer-tag",
		remainingDepth: 1,
		budget,
		deadlineAt,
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

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function startedPids(env: DispatchEnv): number[] {
	const log = fs.existsSync(env.log ?? "") ? fs.readFileSync(env.log ?? "", "utf8") : "";
	return log.split("\n").filter((l) => l.includes(" start ")).map((l) => Number(l.split(" ")[0]));
}

interface TopLevelRun {
	readonly env: DispatchEnv;
	readonly result: DispatchOnceResult;
}

const topLevel = { run: undefined as Promise<TopLevelRun> | undefined };

function topLevelRun(): Promise<TopLevelRun> {
	topLevel.run ??= (async () => {
		const env = build({ nester: NESTER, leaf: { tools: ["read"] } });
		const result = await dispatchOnce(env, { tasks: [{ agent: "nester", task: "t" }, { agent: "leaf", task: "t" }] });
		assert.equal(result.out.isError, false, result.text);
		return { env, result };
	})();
	return topLevel.run;
}

test("top level: the coordinator starts lazily, only when a child can dispatch", async () => {
	const none = build({ leaf: { tools: ["read"] } });
	const r0 = await dispatchOnce(none, { tasks: [{ agent: "leaf", task: "t" }] });
	assert.equal(r0.out.isError, false, r0.text);
	assert.equal(defaultBudgetOwner.isStarted, false);
	await topLevelRun();
	assert.equal(defaultBudgetOwner.isStarted, true);
});

test("top level: the handle socket directory is private and short enough for sun_path", async () => {
	const { env } = await topLevelRun();
	const handle = handleOf(at(capturesOf(env).filter((c) => "PI_SUBAGENT_NESTING" in c.env), 0));
	assert.equal(fs.statSync(path.dirname(handle.socketPath)).mode & 0o777, 0o700);
	assert.ok(handle.socketPath.length < 104);
});

test("top level: the handle reaches only the dispatching child and its token appears in no other output", async () => {
	const { env, result } = await topLevelRun();
	const caps = capturesOf(env);
	const handle = handleOf(at(caps.filter((c) => "PI_SUBAGENT_NESTING" in c.env), 0));
	const leaf = at(caps.filter((c) => !("PI_SUBAGENT_NESTING" in c.env)), 0);
	for (const [k, v] of Object.entries(leaf.env)) assert.ok(!v.includes(handle.token) && !v.includes(handle.socketPath), k);
	for (const a of leaf.argv) assert.ok(!a.includes(handle.token));
	const visible = JSON.stringify({ text: result.text, details: result.details, out: result.out });
	assert.ok(!visible.includes(handle.token));
	assert.ok(!visible.includes(handle.socketPath));
});

test("nested dispatcher: a context with no budget handle is refused before anything is spawned", async () => {
	const env = build({ leaf: { tools: ["read"] } });
	const r = await withEnv(nestedEnv(null), () => dispatchOnce(env, { tasks: [{ agent: "leaf", task: "t" }] }));
	assert.equal(r.out.isError, true);
	assert.match(r.text, /no budget coordinator handle/);
	assert.equal(capturesOf(env).length, 0);
});

test("nested dispatcher: an unreachable coordinator refuses the dispatch before spawning anything, without leaking the handle", async () => {
	const env = build({ leaf: { tools: ["read"] } });
	const handle: BudgetHandle = { socketPath: path.join(os.tmpdir(), "bd-missing.sock"), token: "ab".repeat(24) };
	const r = await withEnv(nestedEnv(handle), () => dispatchOnce(env, { tasks: [{ agent: "leaf", task: "t" }] }));
	assert.equal(r.out.isError, true);
	assert.match(r.text, /budget coordinator is unreachable/);
	assert.ok(!r.text.includes(handle.token) && !r.text.includes(handle.socketPath));
	assert.equal(capturesOf(env).length, 0);
});

async function startedHangingRun(extra: { signal?: AbortSignal; deadlineAt?: number }, handle: BudgetHandle) {
	const env = build({ leaf: { tools: ["read"] } }, HANG);
	const tasks = [1, 2, 3].map((n) => ({ agent: "leaf", task: `t${n}` }));
	const run = withEnv(nestedEnv(handle, extra.deadlineAt), () => dispatchOnce(env, { tasks }, {}, extra.signal ? { signal: extra.signal } : {}));
	await until(() => startedPids(env).length === 3, "three children to start", 15_000);
	return { run, pids: startedPids(env) };
}

async function assertTerminated(pids: readonly number[]): Promise<void> {
	await until(() => !pids.some(alive), "children to terminate", 15_000);
}

test("nested dispatcher: losing the coordinator aborts the in-flight dispatch, fails every task with the coordinator reason and terminates the children", async () => {
	const coordinator = await startCoordinator(4);
	const { run, pids } = await startedHangingRun({}, coordinator.handle);
	assert.ok(pids.every(alive));
	coordinator.close();
	const r = await run;
	assert.equal(r.out.isError, true);
	for (const res of r.details.results) {
		assert.equal(res.status, "aborted");
		assert.match(res.error ?? "", /budget coordinator was lost/);
	}
	await assertTerminated(pids);
	assert.ok(!r.text.includes(coordinator.handle.token));
});

test("nested dispatcher: a user abort keeps its own status and message and never mentions the coordinator", async () => {
	const coordinator = await startCoordinator(4);
	const ac = new AbortController();
	const { run, pids } = await startedHangingRun({ signal: ac.signal }, coordinator.handle);
	ac.abort();
	const r = await run;
	for (const res of r.details.results) {
		assert.equal(res.status, "aborted");
		assert.doesNotMatch(res.error ?? "", /coordinator/);
	}
	assert.equal(coordinator.isClosed, false);
	await assertTerminated(pids);
});

test("nested dispatcher: a batch timeout keeps its own status and message and never mentions the coordinator", async () => {
	const coordinator = await startCoordinator(4);
	const { run, pids } = await startedHangingRun({ deadlineAt: Date.now() + 4_000 }, coordinator.handle);
	const r = await run;
	for (const res of r.details.results) {
		assert.match(res.status, /^timeout/);
		assert.doesNotMatch(res.error ?? "", /coordinator/);
	}
	assert.equal(coordinator.isClosed, false);
	await assertTerminated(pids);
});
