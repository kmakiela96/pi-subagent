import test from "node:test";
import assert from "node:assert/strict";
import { terminateGroup, type TerminateDeps } from "../../extensions/subagent/process/watchdog.ts";
import { trackChild, untrackChild } from "../../extensions/subagent/process/lifecycle.ts";
import { at } from "../support/at.ts";
import type { Snapshot } from "../support/types.ts";

const FAKE_PID = 99_999_991;
const alive = (pid: number = FAKE_PID): Snapshot => new Map([[pid, { ppid: 1, start: "s", zombie: false, tags: [] }]]);
const other = (): Snapshot => new Map([[99_999_992, { ppid: 1, start: "o", zombie: false, tags: [] }]]);
const shortSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, Math.min(ms, 20)));

type KillCall = readonly [pid: number, signal: string | number | undefined];

function spyKill(): { calls: KillCall[]; restore: () => void } {
	const calls: KillCall[] = [];
	const orig = process.kill;
	process.kill = (pid, sig) => {
		calls.push([pid, sig]);
		return true;
	};
	return { calls, restore: () => (process.kill = orig) };
}

const groupSignals = (calls: readonly KillCall[], sig: string): number => calls.filter(([p, s]) => p === -FAKE_PID && s === sig).length;

test("terminateGroup: awaits an async snapshot between polls without blocking the event loop", async () => {
	const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
	let snapshots = 0;
	const deps: TerminateDeps = {
		snapshot: async () => {
			snapshots++;
			await delay(40);
			return alive();
		},
		sleep: delay,
	};
	const spy = spyKill();
	let ticks = 0;
	const ticker = setInterval(() => ticks++, 5);
	const started = Date.now();
	try {
		const pending = terminateGroup(FAKE_PID, 300, undefined, deps);
		assert.ok(pending instanceof Promise);
		await pending;
	} finally {
		clearInterval(ticker);
		spy.restore();
	}
	assert.ok(Date.now() - started >= 300);
	assert.ok(snapshots >= 3, `snapshots=${snapshots}`);
	assert.ok(ticks >= 20, `ticks=${ticks}`);
});

test("terminateGroup: resolves after the first poll when the root is absent from a non-empty snapshot", async () => {
	let snapshots = 0;
	const spy = spyKill();
	try {
		await terminateGroup(FAKE_PID, 5000, undefined, {
			snapshot: async () => {
				snapshots++;
				return other();
			},
			sleep: async () => {},
		});
	} finally {
		spy.restore();
	}
	assert.equal(snapshots, 2);
	assert.equal(groupSignals(spy.calls, "SIGTERM"), 0);
	assert.equal(groupSignals(spy.calls, "SIGKILL"), 0);
});

test("terminateGroup: an always-empty snapshot is unknown, so it signals, retries and SIGKILLs at the deadline", async () => {
	let snapshots = 0;
	const spy = spyKill();
	try {
		await terminateGroup(FAKE_PID, 150, undefined, {
			snapshot: async () => {
				snapshots++;
				return new Map();
			},
			sleep: shortSleep,
		});
	} finally {
		spy.restore();
	}
	assert.ok(snapshots > 2, `snapshots=${snapshots}`);
	assert.ok(groupSignals(spy.calls, "SIGTERM") >= 2, JSON.stringify(spy.calls));
	assert.equal(groupSignals(spy.calls, "SIGKILL"), 1);
});

test("terminateGroup: first snapshot fails, later snapshots show root alive then gone", async () => {
	const seq: Snapshot[] = [new Map(), alive(), other()];
	let i = 0;
	const spy = spyKill();
	try {
		await terminateGroup(FAKE_PID, 5000, undefined, {
			snapshot: async () => at(seq, Math.min(i++, seq.length - 1)),
			sleep: async () => {},
		});
	} finally {
		spy.restore();
	}
	assert.equal(i, 3);
	assert.ok(groupSignals(spy.calls, "SIGTERM") >= 1);
	assert.equal(groupSignals(spy.calls, "SIGKILL"), 0);
});

test("terminateGroup: a mid-loop snapshot failure retries SIGTERM and escalates to SIGKILL at the deadline", async () => {
	let i = 0;
	const spy = spyKill();
	try {
		await terminateGroup(FAKE_PID, 150, undefined, {
			snapshot: async () => (i++ === 0 ? alive() : new Map()),
			sleep: shortSleep,
		});
	} finally {
		spy.restore();
	}
	assert.ok(groupSignals(spy.calls, "SIGTERM") >= 2, JSON.stringify(spy.calls));
	assert.equal(groupSignals(spy.calls, "SIGKILL"), 1);
});

test("terminateGroup: a tracked root missing from a non-empty snapshot is unknown, not dead", async () => {
	trackChild(FAKE_PID);
	const spy = spyKill();
	try {
		await terminateGroup(FAKE_PID, 150, undefined, {
			snapshot: async () => other(),
			sleep: shortSleep,
		});
	} finally {
		spy.restore();
		untrackChild(FAKE_PID);
	}
	assert.ok(groupSignals(spy.calls, "SIGTERM") >= 2, JSON.stringify(spy.calls));
	assert.equal(groupSignals(spy.calls, "SIGKILL"), 1);
});

test("terminateGroup: an aborted signal stops polling", async () => {
	const ac = new AbortController();
	let snapshots = 0;
	const spy = spyKill();
	try {
		await terminateGroup(
			FAKE_PID,
			5000,
			undefined,
			{
				snapshot: async () => {
					snapshots++;
					if (snapshots === 2) ac.abort();
					return alive();
				},
				sleep: async () => {},
			},
			ac.signal,
		);
	} finally {
		spy.restore();
	}
	assert.equal(snapshots, 2);
	assert.equal(groupSignals(spy.calls, "SIGKILL"), 0);
});
