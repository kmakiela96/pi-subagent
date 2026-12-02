import test from "node:test";
import assert from "node:assert/strict";
import { childDeadline, DEADLINE_MARGIN_MS, deadlineBounds, type DeadlineDurations, type DeadlineTimestamps } from "../../extensions/subagent/policy/depth.ts";
import {
	canHeartbeat,
	heartbeatIntervalMs,
	MAX_HEARTBEAT_MS,
	MIN_TOOL_IDLE_FOR_NESTING_MS,
	mustRefuseForToolIdle,
} from "../../extensions/subagent/policy/heartbeat.ts";
import { formatUsage } from "../../extensions/subagent/run/output.ts";
import { renderResult } from "../../extensions/subagent/host/render.ts";
import { sumUsage, type UsageStats } from "../../extensions/subagent/shared/types.ts";
import { heartbeatDetails, startDispatchHeartbeat, startHeartbeat, type HeartbeatTimers } from "../../extensions/subagent/host/heartbeat.ts";
import { acquireSlot, DEADLINE_WHILE_QUEUED, type BudgetAccess, type SlotClock } from "../../extensions/subagent/run/budget-access.ts";
import { BudgetAbortedError, BudgetLostError, type BudgetPort, type Lease } from "../../extensions/subagent/process/budget-port.ts";
import { Watchdog, type BudgetName } from "../../extensions/subagent/process/watchdog.ts";

const BIG = 1_000_000_000;

function bounds(at: Partial<DeadlineTimestamps>, within: Partial<DeadlineDurations> = {}) {
	return deadlineBounds({ batchDeadline: BIG, spawnAt: 0, ...at }, { toolAbsoluteMs: BIG, ownBatchMs: BIG, ...within });
}

test("child deadline: the earliest of the three bounds wins and the margin is taken off it", () => {
	const rows: Array<[string, ReturnType<typeof bounds>, number]> = [
		["parent batch deadline", bounds({ batchDeadline: 100_000 }), 100_000 - DEADLINE_MARGIN_MS],
		["tool absolute limit on the child's dispatch call", bounds({}, { toolAbsoluteMs: 50_000 }), 50_000 - DEADLINE_MARGIN_MS],
		["the child's own batch limit", bounds({}, { ownBatchMs: 40_000 }), 36_000],
		["short remaining time shrinks the margin to a tenth", bounds({ batchDeadline: 1_000 }), 900],
		["durations count from the spawn instant", bounds({ spawnAt: 10_000, batchDeadline: 500_000 }, { toolAbsoluteMs: 20_000 }), 28_000],
		["no time left at spawn leaves the spawn instant", bounds({ batchDeadline: 0 }), 0],
	];
	for (const [name, b, expected] of rows) {
		assert.equal(childDeadline(b), expected, name);
		assert.ok(childDeadline(b) >= b.at.spawnAt, `${name}: not before spawn`);
		assert.ok(childDeadline(b) <= b.at.batchDeadline, `${name}: never beyond the parent`);
	}
});

test("child deadline: a parent deadline already before the spawn instant is kept, never extended to the spawn instant", () => {
	const b = bounds({ batchDeadline: 5_000, spawnAt: 8_000 });
	assert.equal(childDeadline(b), 5_000);
	assert.ok(childDeadline(b) <= b.at.batchDeadline);
});

test("child deadline is monotone down the levels: a grandchild's deadline never exceeds its parent's", () => {
	const level1 = childDeadline(bounds({ batchDeadline: 100_000 }, { toolAbsoluteMs: 90_000 }));
	const level2 = childDeadline(bounds({ batchDeadline: level1, spawnAt: 20_000 }, { toolAbsoluteMs: 90_000 }));
	assert.ok(level2 < level1);
	assert.ok(level2 >= 20_000);
});

test("heartbeat interval: a quarter of the idle limit, clamped, and absent below the minimum", () => {
	const rows: Array<[number, number | null]> = [
		[MIN_TOOL_IDLE_FOR_NESTING_MS - 1, null],
		[MIN_TOOL_IDLE_FOR_NESTING_MS, 500],
		[10_000, 2_500],
		[60_000, MAX_HEARTBEAT_MS],
		[2_000_000_000, MAX_HEARTBEAT_MS],
		[Number.NaN, null],
	];
	for (const [idle, expected] of rows) assert.equal(heartbeatIntervalMs(idle), expected, String(idle));
	for (const idle of [2_000, 3_333, 10_000, 59_999, 600_000]) {
		const hb = heartbeatIntervalMs(idle);
		assert.ok(hb !== null && hb * 4 <= idle);
	}
});

function fakeTimers() {
	const state = { fn: null as (() => void) | null, ms: 0, cleared: 0 };
	const timers: HeartbeatTimers<number> = {
		setInterval: (fn, ms) => {
			state.fn = fn;
			state.ms = ms;
			return 1;
		},
		clearInterval: () => {
			state.cleared++;
			state.fn = null;
		},
	};
	return { state, timers };
}

test("heartbeat: ticks at the derived interval, sends a constant-size payload, stops when stopped or aborted", () => {
	const ac = new AbortController();
	const { state, timers } = fakeTimers();
	let sent = 0;
	const stop = startHeartbeat({ toolIdleMs: 10_000, signal: ac.signal, send: () => void sent++, timers });
	assert.equal(state.ms, 2_500);
	state.fn?.();
	state.fn?.();
	assert.equal(sent, 2);
	assert.deepEqual(heartbeatDetails(), { kind: "heartbeat", version: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 } });
	stop();
	assert.equal(state.fn, null);
	stop();

	const second = fakeTimers();
	const ac2 = new AbortController();
	startHeartbeat({ toolIdleMs: 10_000, signal: ac2.signal, send: () => void sent++, timers: second.timers });
	ac2.abort();
	assert.equal(second.state.fn, null);
	assert.equal(second.state.cleared, 1);
	assert.equal(sent, 2);
});

test("heartbeat: an idle limit too small to heartbeat schedules nothing, and an already-aborted signal never starts", () => {
	const none = fakeTimers();
	startHeartbeat({ toolIdleMs: 1_000, signal: new AbortController().signal, send: () => undefined, timers: none.timers });
	assert.equal(none.state.fn, null);
	const ac = new AbortController();
	ac.abort();
	const pre = fakeTimers();
	startHeartbeat({ toolIdleMs: 10_000, signal: ac.signal, send: () => undefined, timers: pre.timers });
	assert.equal(pre.state.fn, null);
});

function watchdogHarness() {
	const clock = { t: 1000 };
	const fired: BudgetName[] = [];
	const wd = new Watchdog({ idleMs: 100_000, toolIdleMs: 2_000, toolAbsoluteMs: 10_000, batchAbsoluteMs: BIG }, (b) => fired.push(b), () => clock.t, 1000, null);
	return { clock, fired, wd };
}

test("watchdog: heartbeat updates keep a waiting dispatch call alive past the idle limit but never past the absolute limit", () => {
	const { clock, fired, wd } = watchdogHarness();
	wd.noteEvent({ type: "tool_execution_start", toolCallId: "d" });
	for (let i = 0; i < 19; i++) {
		clock.t += 500;
		wd.noteEvent({ type: "tool_execution_update", toolCallId: "d" });
		wd.tick();
	}
	assert.deepEqual(fired, []);
	clock.t += 500;
	wd.noteEvent({ type: "tool_execution_update", toolCallId: "d" });
	wd.tick();
	assert.deepEqual(fired, ["toolAbsoluteMs"]);
	wd.stop();
});

test("watchdog: a dispatch call whose heartbeats stop is killed as idle at the idle limit", () => {
	const { clock, fired, wd } = watchdogHarness();
	wd.noteEvent({ type: "tool_execution_start", toolCallId: "d" });
	clock.t += 1_500;
	wd.noteEvent({ type: "tool_execution_update", toolCallId: "d" });
	clock.t += 1_999;
	wd.tick();
	assert.deepEqual(fired, []);
	clock.t += 1;
	wd.tick();
	assert.deepEqual(fired, ["toolIdleMs"]);
	wd.stop();
});

function neverGranting(): { access: BudgetAccess; aborted: () => boolean } {
	let aborted = false;
	const port: BudgetPort = {
		lost: new Promise<BudgetLostError>(() => undefined),
		acquire: (_kind, signal) =>
			new Promise<Lease>((_res, rej) => {
				const onAbort = (): void => {
					aborted = true;
					rej(new BudgetAbortedError());
				};
				if (signal?.aborted) onAbort();
				else signal?.addEventListener("abort", onAbort, { once: true });
			}),
	};
	return { access: { kind: "top-level", handle: async () => ({ socketPath: "/x", token: "t" }), port: async () => port }, aborted: () => aborted };
}

test("a slot wait is abandoned at the deadline with the batch-timeout status and a clear reason", async () => {
	const { access, aborted } = neverGranting();
	const r = await acquireSlot(access, 0, "a", undefined, Date.now() + 30);
	assert.equal(r.ok, false);
	if (r.ok) return;
	assert.equal(r.status, "timeout:batchAbsoluteMs");
	assert.equal(r.error, DEADLINE_WHILE_QUEUED);
	assert.match(r.error, /batchAbsoluteMs.*inherits.*parent.*not carried past the deadline/);
	assert.ok(aborted());
});

test("a user abort during the slot wait keeps its own status even with a deadline pending", async () => {
	const { access } = neverGranting();
	const ac = new AbortController();
	const pending = acquireSlot(access, 0, "a", ac.signal, Date.now() + 600_000);
	ac.abort();
	const r = await pending;
	assert.equal(r.ok, false);
	if (!r.ok) assert.equal(r.status, "aborted");
});

test("without a deadline the slot wait is unchanged", async () => {
	const held: Lease = { kind: "leaf", release: () => undefined, lost: new Promise<BudgetLostError>(() => undefined) };
	const access: BudgetAccess = {
		kind: "top-level",
		handle: async () => ({ socketPath: "/x", token: "t" }),
		port: async () => ({ lost: new Promise<BudgetLostError>(() => undefined), acquire: async () => held }),
	};
	const r = await acquireSlot(access, 0, "a", undefined);
	assert.ok(r.ok && r.lease === held);
});

test("heartbeat: a throwing send never escapes the tick and stops the heartbeat", () => {
	const { state, timers } = fakeTimers();
	startHeartbeat({
		toolIdleMs: 10_000,
		signal: new AbortController().signal,
		send: () => {
			throw new Error("boom");
		},
		timers,
	});
	const tick = state.fn;
	assert.ok(tick);
	assert.doesNotThrow(() => tick());
	assert.equal(state.cleared, 1);
	assert.equal(state.fn, null);
});

test("heartbeat: a stale tick after abort stops without sending", () => {
	const ac = new AbortController();
	let sent = 0;
	let tick: (() => void) | null = null;
	let cleared = 0;
	startHeartbeat({
		toolIdleMs: 10_000,
		signal: ac.signal,
		send: () => void sent++,
		timers: {
			setInterval: (fn) => {
				tick = fn;
				return 7;
			},
			clearInterval: () => void cleared++,
		},
	});
	ac.abort();
	assert.equal(cleared, 1);
	assert.ok(tick);
	(tick as () => void)();
	assert.equal(sent, 0);
});

function fakeClock() {
	const s = { fn: null as (() => void) | null, ms: -1, cleared: 0, set: 0, now: 1_000 };
	const clock: SlotClock<number> = {
		now: () => s.now,
		setTimeout: (fn, ms) => {
			s.fn = fn;
			s.ms = ms;
			s.set++;
			return 9;
		},
		clearTimeout: () => void s.cleared++,
	};
	return { s, clock };
}

function portAccess(acquire: BudgetPort["acquire"]): BudgetAccess {
	return {
		kind: "top-level",
		handle: async () => ({ socketPath: "/x", token: "t" }),
		port: async () => ({ lost: new Promise<BudgetLostError>(() => undefined), acquire }),
	};
}

test("slot deadline: a lost or other error after the deadline fired keeps its own status", async () => {
	for (const [err, status] of [
		[new BudgetLostError("gone"), "aborted"],
		[new Error("other"), "failed"],
	] as const) {
		const { s, clock } = fakeClock();
		const access = portAccess(
			() =>
				new Promise<Lease>((_res, rej) => {
					s.fn?.();
					rej(err);
				}),
		);
		const r = await acquireSlot(access, 0, "a", undefined, 2_000, clock);
		assert.ok(!r.ok);
		if (!r.ok) {
			assert.equal(r.status, status);
			assert.notEqual(r.error, DEADLINE_WHILE_QUEUED);
		}
		assert.equal(s.cleared, 1);
	}
});

test("slot deadline: a user abort racing the deadline stays aborted", async () => {
	const { s, clock } = fakeClock();
	const ac = new AbortController();
	const access = portAccess(
		(_k, signal) =>
			new Promise<Lease>((_res, rej) => {
				signal?.addEventListener("abort", () => rej(new BudgetAbortedError()), { once: true });
				ac.abort();
				s.fn?.();
			}),
	);
	const r = await acquireSlot(access, 0, "a", ac.signal, 2_000, clock);
	assert.ok(!r.ok);
	if (!r.ok) assert.equal(r.status, "aborted");
	assert.equal(s.cleared, 1);
});

test("slot deadline: a deadline already in the past fires with delay 0 and maps to the batch timeout", async () => {
	const { s, clock } = fakeClock();
	const access = portAccess(
		(_k, signal) =>
			new Promise<Lease>((_res, rej) => {
				signal?.addEventListener("abort", () => rej(new BudgetAbortedError()), { once: true });
				s.fn?.();
			}),
	);
	const r = await acquireSlot(access, 0, "a", undefined, 500, clock);
	assert.equal(s.ms, 0);
	assert.ok(!r.ok);
	if (!r.ok) assert.equal(r.status, "timeout:batchAbsoluteMs");
	assert.equal(s.cleared, 1);
});

test("slot deadline: a huge deadline is clamped to the largest timer delay", async () => {
	const { s, clock } = fakeClock();
	const held: Lease = { kind: "leaf", release: () => undefined, lost: new Promise<BudgetLostError>(() => undefined) };
	const r = await acquireSlot(portAccess(async () => held), 0, "a", undefined, 1_000 + 2 ** 33, clock);
	assert.equal(s.ms, 2 ** 31 - 1);
	assert.ok(r.ok);
	assert.equal(s.cleared, 1);
});

test("slot deadline: the timer is cleared on success, abort and failure", async () => {
	const held: Lease = { kind: "leaf", release: () => undefined, lost: new Promise<BudgetLostError>(() => undefined) };
	const ok = fakeClock();
	await acquireSlot(portAccess(async () => held), 0, "a", undefined, 5_000, ok.clock);
	assert.equal(ok.s.cleared, 1);
	const ab = fakeClock();
	const ac = new AbortController();
	ac.abort();
	await acquireSlot(portAccess(async () => Promise.reject(new BudgetAbortedError())), 0, "a", ac.signal, 5_000, ab.clock);
	assert.equal(ab.s.cleared, 1);
	const bad = fakeClock();
	await acquireSlot(portAccess(async () => Promise.reject(new Error("x"))), 0, "a", undefined, 5_000, bad.clock);
	assert.equal(bad.s.cleared, 1);
});

test("heartbeat policy: only a dispatching child with positive effective depth can be refused for a small idle limit", () => {
	const tiny = MIN_TOOL_IDLE_FOR_NESTING_MS - 1;
	const rows: Array<[string, { effectiveDepth: number; holdsDispatcher: boolean; toolIdleMs: number }, boolean]> = [
		["depth 0 with a tiny limit", { effectiveDepth: 0, holdsDispatcher: false, toolIdleMs: tiny }, false],
		["depth 0 holding the dispatcher", { effectiveDepth: 0, holdsDispatcher: true, toolIdleMs: tiny }, false],
		["depth above 0 without the dispatcher", { effectiveDepth: 1, holdsDispatcher: false, toolIdleMs: tiny }, false],
		["depth 1 dispatcher with a tiny limit", { effectiveDepth: 1, holdsDispatcher: true, toolIdleMs: tiny }, true],
		["depth 2 dispatcher with a tiny limit", { effectiveDepth: 2, holdsDispatcher: true, toolIdleMs: tiny }, true],
		["depth 1 dispatcher at the minimum", { effectiveDepth: 1, holdsDispatcher: true, toolIdleMs: MIN_TOOL_IDLE_FOR_NESTING_MS }, false],
	];
	for (const [name, input, refused] of rows) assert.equal(mustRefuseForToolIdle(input), refused, name);
	assert.equal(canHeartbeat(tiny), false);
	assert.equal(canHeartbeat(MIN_TOOL_IDLE_FOR_NESTING_MS), true);
});

test("dispatch heartbeat: nothing starts without a nested context or an update callback, and nothing is sent after the signal aborts", () => {
	const ac = new AbortController();
	let sent = 0;
	startDispatchHeartbeat({ nested: undefined, onUpdate: () => void sent++, signal: ac.signal });
	startDispatchHeartbeat({ nested: { toolIdleMs: 10_000 }, onUpdate: undefined, signal: ac.signal });
	const stop = startDispatchHeartbeat({ nested: { toolIdleMs: 10_000 }, onUpdate: () => void sent++, signal: ac.signal });
	stop();
	ac.abort();
	assert.equal(sent, 0);
});

const usageOf = (input: number, cost: number, incomplete?: true): UsageStats => ({ input, output: 0, cacheRead: 0, cacheWrite: 0, cost, contextTokens: 5, turns: 1, ...(incomplete ? { incomplete } : {}) });

test("heartbeat carries the summed usage of the results it is given, in constant size", () => {
	const small = heartbeatDetails([usageOf(1, 0.5)]);
	const big = heartbeatDetails(Array.from({ length: 50 }, () => usageOf(1000, 0.5, true)));
	assert.deepEqual(small.usage, { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.5, contextTokens: 0, turns: 1 });
	assert.equal(big.usage.input, 50_000);
	assert.equal(big.usage.incomplete, true);
});

test("dispatch heartbeat sends the current usage on every tick", () => {
	const ac = new AbortController();
	const seen: number[] = [];
	let input = 0;
	const { state, timers } = fakeTimers();
	const stop = startDispatchHeartbeat({
		nested: { toolIdleMs: MIN_TOOL_IDLE_FOR_NESTING_MS },
		onUpdate: (up) => void seen.push(up.details.usage.input),
		signal: ac.signal,
		usage: () => [usageOf((input += 10), 0)],
		timers,
	});
	state.fn?.();
	state.fn?.();
	stop();
	assert.deepEqual(seen, [10, 20]);
});

test("sumUsage adds figures, keeps the context out of the total and flags incompleteness", () => {
	const total = sumUsage([usageOf(1, 0.1), usageOf(2, 0.2), usageOf(3, 0.3, true)]);
	assert.equal(total.input, 6);
	assert.ok(Math.abs(total.cost - 0.6) < 1e-9);
	assert.equal(total.turns, 3);
	assert.equal(total.contextTokens, 0);
	assert.equal(total.incomplete, true);
	assert.ok(!("incomplete" in sumUsage([usageOf(1, 0)])));
});

test("formatUsage marks an incomplete figure and says nothing otherwise", () => {
	assert.ok(formatUsage(usageOf(10, 0, true)).includes("incomplete"));
	assert.ok(!formatUsage(usageOf(10, 0)).includes("incomplete"));
});

test("renderResult total line carries the incomplete marker when any task is incomplete", () => {
	const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
	const task = (usage: UsageStats) => ({ index: 0, agent: "a", task: "t", status: "ok", exitCode: 0, elapsedMs: 1, usage, retainedText: "x", displayItems: [], running: false, stderr: "" });
	const render = (usages: readonly UsageStats[]): string => {
		const component = renderResult({ content: [{ type: "text", text: "x" }], details: { agentScope: "both", projectAgentsDir: null, configPath: null, results: usages.map(task) } } as never, { expanded: false, isPartial: false }, theme as never, {} as never);
		return component.render(200).join("\n");
	};
	assert.ok(render([usageOf(1, 0), usageOf(2, 0, true)]).includes("incomplete"));
	assert.ok(!render([usageOf(1, 0), usageOf(2, 0)]).includes("incomplete"));
});
