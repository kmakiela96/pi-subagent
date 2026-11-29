import test from "node:test";
import assert from "node:assert/strict";
import { descendantsIn, sessionsLedIn, liveSessions, sameProcess, runningIn, survivorsIn, rootsSurvivingIn } from "../../extensions/subagent/process/tree.ts";
import type { ProcInfo, Snapshot } from "../support/types.ts";

type ProcExtra = Partial<Omit<ProcInfo, "ppid">>;
type ProcRow = readonly [pid: number, ppid: number, extra?: ProcExtra];

const B = 4_000_000;

function snap(rows: readonly ProcRow[]): Snapshot {
	const m: Snapshot = new Map();
	for (const [pid, ppid, extra = {}] of rows) m.set(pid, { ppid, start: `s${pid}`, zombie: false, tags: [], ...extra });
	return m;
}

const keys = (m: ReadonlyMap<number, unknown>): number[] => [...m.keys()].sort((x, y) => x - y);

function startOfRow(s: Snapshot, pid: number): string {
	const info = s.get(pid);
	assert.ok(info, `row ${pid} present`);
	return info.start;
}

test("tree: empty table and absent root yield no descendants", () => {
	assert.equal(descendantsIn(new Map(), B).size, 0);
	assert.equal(descendantsIn(snap([[B + 1, B + 2]]), B).size, 0);
});

test("tree: nested descendants are found transitively with their start times, root excluded", () => {
	const s = snap([[B, 1], [B + 1, B], [B + 2, B + 1], [B + 3, B + 2], [B + 9, 1]]);
	const d = descendantsIn(s, B);
	assert.deepEqual(keys(d), [B + 1, B + 2, B + 3]);
	assert.equal(d.get(B + 3), `s${B + 3}`);
});

test("tree: reparented orphans are found by tag, together with their children", () => {
	const s = snap([[B, 1], [B + 1, 1, { tags: ["t1"] }], [B + 2, B + 1], [B + 3, 1, { tags: ["other"] }]]);
	assert.deepEqual(keys(descendantsIn(s, B)), []);
	assert.deepEqual(keys(descendantsIn(s, B, { tag: "t1" })), [B + 1, B + 2]);
});

test("tree: a session-leader root pulls in reparented members of its session", () => {
	const s = snap([[B, 1, { sid: B }], [B + 1, 1, { sid: B }], [B + 2, 1, { sid: B + 50 }]]);
	assert.deepEqual(keys(descendantsIn(s, B)), [B + 1]);
});

test("tree: explicit scope sessions are included, sid <= 1 is ignored", () => {
	const s = snap([[B + 1, 1, { sid: B + 70 }], [B + 2, 1, { sid: 1 }], [B + 3, B + 1]]);
	assert.deepEqual(keys(descendantsIn(s, -1, { sessions: [B + 70, 1, 0] })), [B + 1, B + 3]);
});

test("tree: the caller's own process and session are never included", () => {
	const own = process.pid;
	const s = snap([[B, 1], [own, B, { sid: B + 80 }], [B + 1, own], [B + 2, 1, { sid: B + 80 }]]);
	const d = descendantsIn(s, B, { sessions: [B + 80] });
	assert.equal(d.has(own), false);
	assert.equal(d.has(B + 1), false);
	assert.equal(d.has(B + 2), false);
});

test("tree: cycles and self-parent entries terminate without duplicating", () => {
	const s = snap([[B, B], [B + 1, B + 2], [B + 2, B + 1], [B + 3, B]]);
	assert.deepEqual(keys(descendantsIn(s, B)), [B + 3]);
	assert.deepEqual(keys(descendantsIn(s, B + 1)), [B + 2]);
});

test("tree: session helpers report leaders and live sessions", () => {
	const s = snap([[B, 1, { sid: B }], [B + 1, B, { sid: B }], [B + 2, 1, { sid: B + 5 }]]);
	assert.deepEqual(sessionsLedIn(s, [B, B + 1, B + 2, B + 99]), [B]);
	assert.deepEqual([...liveSessions(s, [B, B + 5, B + 6])].sort(), [B, B + 5].sort());
});

test("tree: identity checks reject reused pids and zombies", () => {
	const s = snap([[B, 1], [B + 1, 1, { zombie: true }]]);
	assert.equal(sameProcess(s, B, `s${B}`), true);
	assert.equal(sameProcess(s, B, "other"), false);
	assert.equal(sameProcess(s, B + 1, `s${B + 1}`), false);
	assert.equal(sameProcess(s, B + 2, "x"), false);
	assert.equal(runningIn(s, B), true);
	assert.equal(runningIn(s, B + 1), false);
	const known = new Map<number, string>([[B, `s${B}`], [B + 1, `s${B + 1}`], [B + 3, "gone"]]);
	assert.deepEqual([...survivorsIn(s, known).keys()], [B]);
});

test("tree: a root whose pid was reused (different start time) is not a surviving root", () => {
	const first = snap([[B, 1], [B + 1, 1]]);
	const starts = new Map<number, string>([[B, startOfRow(first, B)], [B + 1, startOfRow(first, B + 1)]]);
	const later = snap([[B, 1, { start: "reused" }], [B + 1, 1]]);
	const roots = [{ pid: B }, { pid: B + 1 }, { pid: B + 2 }];
	assert.deepEqual(rootsSurvivingIn(later, roots, starts).map((r) => r.pid), [B + 1]);
	assert.deepEqual(rootsSurvivingIn(snap([[B + 1, 1, { zombie: true }]]), roots, starts), []);
});
