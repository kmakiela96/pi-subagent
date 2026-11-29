import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import fsDefault from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import childProcessDefault from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { descendantsIn, signalGroup, reapSync } from "../../extensions/subagent/process/tree.ts";
import * as lifecycle from "../../extensions/subagent/process/lifecycle.ts";
import { parentGone } from "../../extensions/subagent/parent-guard.ts";
import { importSrc, SRC_FILES } from "../support/src.ts";
import type { ProcInfo, Snapshot } from "../support/types.ts";

const B = 4_100_000;
type SnapRow = readonly [pid: number, ppid: number, extra?: Partial<ProcInfo>];
function snap(rows: readonly SnapRow[]): Snapshot {
	const m: Snapshot = new Map();
	for (const [pid, ppid, extra = {}] of rows) m.set(pid, { ppid, start: `s${pid}`, zombie: false, tags: [], ...extra });
	return m;
}
const keys = (m: ReadonlyMap<number, unknown>): number[] => [...m.keys()].sort((a, b) => a - b);

type KillCall = readonly [pid: number, signal: string | number | undefined];
type KillImpl = (pid: number, sig: string | number | undefined) => true;

function errnoError(code: string): NodeJS.ErrnoException {
	return Object.assign(new Error(code), { code });
}

function spyKill(impl?: KillImpl): { calls: KillCall[]; restore: () => void } {
	const calls: KillCall[] = [];
	const orig = process.kill;
	process.kill = (pid, sig) => {
		calls.push([pid, sig]);
		if (impl) return impl(pid, sig);
		return true;
	};
	return { calls, restore: () => (process.kill = orig) };
}

function blind(fn: () => void): void {
	const fsTarget: Pick<typeof fsDefault, "readdirSync"> = fsDefault;
	const cpTarget: Pick<typeof childProcessDefault, "execFileSync"> = childProcessDefault;
	const origReaddir = fsTarget.readdirSync;
	const origExec = cpTarget.execFileSync;
	try {
		fsTarget.readdirSync = () => {
			throw new Error("blind");
		};
		cpTarget.execFileSync = () => {
			throw new Error("blind");
		};
		syncBuiltinESMExports();
		fn();
	} finally {
		fsTarget.readdirSync = origReaddir;
		cpTarget.execFileSync = origExec;
		syncBuiltinESMExports();
	}
}

test("tree: signalGroup only signals -pid and never falls back to kill(pid) on ESRCH", () => {
	const spy = spyKill(() => {
		throw Object.assign(new Error("no such process"), { code: "ESRCH" });
	});
	let r: boolean;
	try {
		r = signalGroup(B, "SIGTERM");
	} finally {
		spy.restore();
	}
	assert.equal(r, false);
	assert.deepEqual(spy.calls, [[-B, "SIGTERM"]]);
});

test("tree: descendantsIn skips a scoped session whose leader pid was reused with a different start", () => {
	const s = snap([[B + 70, 1, { sid: B + 70, start: "new" }], [B + 71, 1, { sid: B + 70 }]]);
	const reused = descendantsIn(s, -1, { sessions: [B + 70], sessionStarts: new Map([[B + 70, "old"]]) });
	assert.deepEqual(keys(reused), []);
	const same = descendantsIn(s, -1, { sessions: [B + 70], sessionStarts: new Map([[B + 70, "new"]]) });
	assert.deepEqual(keys(same), [B + 70, B + 71]);
	const noStart = descendantsIn(s, -1, { sessions: [B + 70] });
	assert.deepEqual(keys(noStart), [B + 70, B + 71]);
});

test("tree: a scoped session whose leader is absent is still targeted", () => {
	const s = snap([[B + 71, 1, { sid: B + 70 }]]);
	const d = descendantsIn(s, -1, { sessions: [B + 70], sessionStarts: new Map([[B + 70, "old"]]) });
	assert.deepEqual(keys(d), [B + 71]);
});

test("tree: reapSync with an empty first snapshot group-TERMs unseen roots and group-KILLs at the deadline", () => {
	const spy = spyKill();
	const grace = 150;
	const started = Date.now();
	try {
		blind(() => reapSync([{ pid: B + 5 }], new Map(), grace));
	} finally {
		spy.restore();
	}
	const elapsed = Date.now() - started;
	const term = spy.calls.filter(([p, s]) => p === -(B + 5) && s === "SIGTERM").length;
	const kill = spy.calls.filter(([p, s]) => p === -(B + 5) && s === "SIGKILL").length;
	assert.equal(term, 1, JSON.stringify(spy.calls));
	assert.equal(kill, 1, JSON.stringify(spy.calls));
	assert.ok(elapsed >= grace, `elapsed=${elapsed}`);
});

test("tree: reapSync accepts straySessionStarts as a fifth parameter", () => {
	const spy = spyKill();
	try {
		blind(() => reapSync([], new Map(), 50, [B + 9], new Map([[B + 9, "x"]])));
	} finally {
		spy.restore();
	}
});

test("lifecycle: sessions file reads pid\\tstart lines and legacy bare pids", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sess-"));
	const file = path.join(dir, "s");
	try {
		fs.writeFileSync(file, `${B + 1}\tMon Jan  1 00:00:00 2024\n${B + 2}\n1\nbad\n`);
		const entries = lifecycle.readSessionEntries(file);
		assert.deepEqual(entries, [{ sid: B + 1, start: "Mon Jan  1 00:00:00 2024" }, { sid: B + 2 }]);
		assert.deepEqual(lifecycle.readSessionsFile(file), [B + 1, B + 2]);
		assert.deepEqual(lifecycle.readSessionEntries(path.join(dir, "missing")), []);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("lifecycle: a child session is dropped after two consecutive empty samples", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sess-"));
	const file = path.join(dir, "s");
	const pid = 99_999_981;
	const sid = 99_999_982;
	fs.writeFileSync(file, `${sid}\tgone\n`);
	lifecycle.trackChild(pid, undefined, file);
	try {
		lifecycle.sample();
		assert.ok([...(lifecycle.scopeFor(pid).sessions ?? [])].includes(sid));
		lifecycle.sample();
		assert.ok(![...(lifecycle.scopeFor(pid).sessions ?? [])].includes(sid));
	} finally {
		lifecycle.untrackChild(pid);
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("lifecycle: sampleAsync does not block the event loop", async () => {
	const pid = 99_999_983;
	lifecycle.trackChild(pid);
	try {
		const p = lifecycle.sampleAsync();
		assert.ok(p instanceof Promise);
		let ran = false;
		setImmediate(() => (ran = true));
		await p;
		assert.equal(ran, true);
	} finally {
		lifecycle.untrackChild(pid);
	}
});

test("parentGone: EPERM means the parent is alive, ESRCH means gone, mismatched ppid means gone", () => {
	const raise = (code: string): KillImpl => () => {
		throw errnoError(code);
	};
	let spy = spyKill(raise("EPERM"));
	try {
		assert.equal(parentGone(4242, 4242), false);
	} finally {
		spy.restore();
	}
	spy = spyKill(raise("ESRCH"));
	try {
		assert.equal(parentGone(4242, 4242), true);
	} finally {
		spy.restore();
	}
	assert.equal(parentGone(4242, 1), true);
});

test("lifecycle: loaded twice, a signal still re-raises to the default action", async () => {
	const second = await importSrc<typeof import("../../extensions/subagent/process/lifecycle.ts")>(SRC_FILES.LIFECYCLE, "?copy=2");
	assert.notEqual(second.trackTempDir, lifecycle.trackTempDir);
	const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "a-"));
	const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "b-"));
	try {
		lifecycle.trackTempDir(dirA);
		second.trackTempDir(dirB);
		const g: unknown = Reflect.get(globalThis, Symbol.for("pi-subagent.lifecycle-handlers"));
		const handlerCount = g instanceof Set ? g.size : undefined;
		assert.ok(g instanceof Set && g.size >= 6, `size=${handlerCount}`);
		const spy = spyKill();
		try {
			process.emit("SIGHUP", "SIGHUP");
		} finally {
			spy.restore();
		}
		assert.ok(
			spy.calls.some(([p, s]) => p === process.pid && s === "SIGHUP"),
			JSON.stringify(spy.calls),
		);
	} finally {
		fs.rmSync(dirA, { recursive: true, force: true });
		fs.rmSync(dirB, { recursive: true, force: true });
	}
});
