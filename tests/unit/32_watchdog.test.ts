import test from "node:test";
import assert from "node:assert/strict";
import { Watchdog, type BudgetName } from "../../extensions/subagent/process/watchdog.ts";
import type { Timeouts } from "../support/types.ts";

type Budgets = Pick<Timeouts, "idleMs" | "toolIdleMs" | "toolAbsoluteMs">;
type WatchdogArgs = ConstructorParameters<typeof Watchdog>;
type Scheduler = NonNullable<WatchdogArgs[4]>;
type ClearIntervalArg = Parameters<typeof clearInterval>[0];

const BUDGETS = { idleMs: 100, toolIdleMs: 50, toolAbsoluteMs: 200 } as const satisfies Budgets;

function fullTimeouts(budgets: Budgets): Timeouts {
	return { ...budgets, batchAbsoluteMs: Number.MAX_SAFE_INTEGER };
}

function harness(timeouts: Budgets = BUDGETS) {
	const clock = { t: 1000 };
	const fired: BudgetName[] = [];
	const scheduled: number[] = [];
	const schedule: Scheduler = (_fn, ms) => {
		scheduled.push(ms);
		return null;
	};
	const wd = new Watchdog(fullTimeouts(timeouts), (b) => fired.push(b), () => clock.t, 2, schedule);
	return { clock, fired, wd, tick: () => wd.tick(), scheduled };
}

test("watchdog: idle budget fires once after silence with no tool in flight", () => {
	const { clock, fired, wd, tick } = harness();
	try {
		clock.t += 99;
		tick();
		assert.deepEqual(fired, []);
		clock.t += 1;
		tick();
		clock.t += 1000;
		tick();
		assert.deepEqual(fired, ["idleMs"]);
	} finally {
		wd.stop();
	}
});

test("watchdog: any event resets the idle budget", () => {
	const { clock, fired, wd, tick } = harness();
	try {
		clock.t += 90;
		wd.noteEvent({ type: "message_update" });
		clock.t += 90;
		tick();
		assert.deepEqual(fired, []);
		assert.equal(wd.idleFor(), 90);
	} finally {
		wd.stop();
	}
});

test("watchdog: idle budget is suspended while a tool call is in flight", () => {
	const { clock, fired, wd, tick } = harness({ idleMs: 100, toolIdleMs: 10_000, toolAbsoluteMs: 10_000 });
	try {
		wd.noteEvent({ type: "tool_execution_start", toolCallId: "a" });
		assert.equal(wd.toolsInFlight, 1);
		clock.t += 500;
		tick();
		assert.deepEqual(fired, []);
		wd.noteEvent({ type: "tool_execution_end", toolCallId: "a" });
		assert.equal(wd.toolsInFlight, 0);
		clock.t += 100;
		tick();
		assert.deepEqual(fired, ["idleMs"]);
	} finally {
		wd.stop();
	}
});

test("watchdog: toolIdleMs fires for one silent call even if another call keeps updating", () => {
	const { clock, fired, wd, tick } = harness({ idleMs: 10_000, toolIdleMs: 50, toolAbsoluteMs: 10_000 });
	try {
		wd.noteEvent({ type: "tool_execution_start", toolCallId: "build" });
		wd.noteEvent({ type: "tool_execution_start", toolCallId: "curl" });
		for (let i = 0; i < 3; i++) {
			clock.t += 20;
			wd.noteEvent({ type: "tool_execution_update", toolCallId: "build" });
		}
		tick();
		assert.deepEqual(fired, ["toolIdleMs"]);
	} finally {
		wd.stop();
	}
});

test("watchdog: toolAbsoluteMs fires for one call while another call is idle-healthy", () => {
	const { clock, fired, wd, tick } = harness({ idleMs: 10_000, toolIdleMs: 50, toolAbsoluteMs: 200 });
	try {
		wd.noteEvent({ type: "tool_execution_start", toolCallId: "old" });
		for (let i = 0; i < 4; i++) {
			clock.t += 40;
			wd.noteEvent({ type: "tool_execution_update", toolCallId: "old" });
		}
		wd.noteEvent({ type: "tool_execution_start", toolCallId: "young" });
		clock.t += 40;
		wd.noteEvent({ type: "tool_execution_update", toolCallId: "old" });
		wd.noteEvent({ type: "tool_execution_update", toolCallId: "young" });
		tick();
		assert.deepEqual(fired, ["toolAbsoluteMs"]);
	} finally {
		wd.stop();
	}
});

test("watchdog: noteEvent after expiry does not refire", () => {
	const { clock, fired, wd, tick } = harness();
	try {
		clock.t += 100;
		tick();
		assert.deepEqual(fired, ["idleMs"]);
		wd.noteEvent({ type: "tool_execution_start", toolCallId: "z" });
		clock.t += 10_000;
		tick();
		wd.noteEvent({ type: "tool_execution_update", toolCallId: "z" });
		tick();
		assert.deepEqual(fired, ["idleMs"]);
	} finally {
		wd.stop();
	}
});

test("watchdog: one tick crossing both tool thresholds fires exactly once", () => {
	const { clock, fired, wd, tick } = harness();
	try {
		wd.noteEvent({ type: "tool_execution_start", toolCallId: "x" });
		clock.t += 10_000;
		tick();
		tick();
		assert.equal(fired.length, 1);
		assert.deepEqual(fired, ["toolIdleMs"]);
	} finally {
		wd.stop();
	}
});

test("watchdog: tool updates reset toolIdleMs but not toolAbsoluteMs", () => {
	const { clock, fired, wd, tick } = harness({ idleMs: 10_000, toolIdleMs: 50, toolAbsoluteMs: 200 });
	try {
		wd.noteEvent({ type: "tool_execution_start", toolCallId: "x" });
		for (let i = 0; i < 4; i++) {
			clock.t += 40;
			wd.noteEvent({ type: "tool_execution_update", toolCallId: "x" });
			tick();
		}
		assert.deepEqual(fired, []);
		clock.t += 40;
		wd.noteEvent({ type: "tool_execution_update", toolCallId: "x" });
		tick();
		assert.deepEqual(fired, ["toolAbsoluteMs"]);
	} finally {
		wd.stop();
	}
});

test("watchdog: an update for an unseen call id starts tracking it", () => {
	const { clock, fired, wd, tick } = harness({ idleMs: 10_000, toolIdleMs: 50, toolAbsoluteMs: 10_000 });
	try {
		wd.noteEvent({ type: "tool_execution_update", toolCallId: "late" });
		assert.equal(wd.toolsInFlight, 1);
		wd.noteEvent({ type: "tool_execution_update" });
		assert.equal(wd.toolsInFlight, 1);
		clock.t += 50;
		tick();
		assert.deepEqual(fired, ["toolIdleMs"]);
	} finally {
		wd.stop();
	}
});

test("watchdog: stop() clears the scheduled timer and nothing fires afterwards", () => {
	const realClear = globalThis.clearInterval;
	const cleared: ClearIntervalArg[] = [];
	globalThis.clearInterval = (h: ClearIntervalArg) => {
		cleared.push(h);
		realClear(h);
	};
	const handle = setInterval(() => {}, 100_000);
	handle.unref();
	const clock = { t: 1000 };
	const fired: BudgetName[] = [];
	try {
		const wd = new Watchdog(fullTimeouts(BUDGETS), (b) => fired.push(b), () => clock.t, 2, () => handle);
		wd.stop();
		assert.deepEqual(cleared, [handle]);
		clock.t += 10_000;
		wd.tick();
		wd.stop();
		assert.deepEqual(fired, []);
		assert.equal(cleared.length, 1);
	} finally {
		globalThis.clearInterval = realClear;
		realClear(handle);
	}
});

test("watchdog: no turn or step limit, many fast events never expire", () => {
	const { clock, fired, wd, tick } = harness();
	try {
		for (let i = 0; i < 200; i++) {
			clock.t += 50;
			wd.noteEvent({ type: "turn_end" });
		}
		tick();
		assert.deepEqual(fired, []);
	} finally {
		wd.stop();
	}
});

test("watchdog: the injected scheduler receives the tick interval and no real timer is created", () => {
	const { scheduled, wd } = harness();
	assert.deepEqual(scheduled, [2]);
	wd.stop();
});
