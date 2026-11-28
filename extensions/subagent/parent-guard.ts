import * as fs from "node:fs";
import { ChildProcess } from "node:child_process";
import * as path from "node:path";
import { descendantsIn, reapSync, type Scope, snapshot, startOf } from "./process/tree.ts";

import { PARENT_PID_ENV, SESSIONS_FILE_NAME, TAG_ENV, TEMP_DIR_ENV } from "./shared/env.ts";

export function parentGone(expected: number, ppid: number = process.ppid): boolean {
	if (ppid !== expected) return true;
	try {
		process.kill(expected, 0);
		return false;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "ESRCH";
	}
}

export function startParentGuard(
	expected: number,
	tempDir: string | undefined,
	onGone: () => void,
	pollMs = 1000,
): NodeJS.Timeout {
	const timer = setInterval(() => {
		if (!parentGone(expected)) return;
		clearInterval(timer);
		if (tempDir) {
			try {
				fs.rmSync(tempDir, { recursive: true, force: true });
			} catch {

			}
		}
		onGone();
	}, pollMs);
	timer.unref?.();
	return timer;
}

const SPAWN_STATE = Symbol.for("pi-subagent.spawn-state");

interface SpawnState {
	sessions: Set<number>;
	starts?: Map<number, string>;
	file: string | undefined;
}

function isSpawnState(v: unknown): v is SpawnState {
	return typeof v === "object" && v !== null && "sessions" in v && v.sessions instanceof Set;
}

export function spawnStarts(): Map<number, string> {
	const existing: unknown = Reflect.get(ChildProcess.prototype, SPAWN_STATE);
	if (isSpawnState(existing)) {
		if (!existing.starts) existing.starts = new Map();
		return existing.starts;
	}
	return new Map();
}

export function recordSpawns(file: string | undefined): Set<number> {
	const proto = ChildProcess.prototype as unknown as { spawn: (...a: unknown[]) => unknown };
	const existing: unknown = Reflect.get(proto, SPAWN_STATE);
	if (isSpawnState(existing)) {
		if (file) existing.file = file;
		if (!existing.starts) existing.starts = new Map();
		return existing.sessions;
	}
	const state: SpawnState = { sessions: new Set<number>(), starts: new Map(), file };
	const original = proto.spawn;
	proto.spawn = function (this: ChildProcess, ...args: unknown[]) {
		const ret = original.apply(this, args);
		const pid = this.pid;
		if (pid) {
			state.sessions.add(pid);
			const start = startOf(pid);
			if (start !== undefined) (state.starts ??= new Map()).set(pid, start);
			if (state.file) {
				try {
					fs.appendFileSync(state.file, start === undefined ? `${pid}\n` : `${pid}\t${start}\n`, { mode: 0o600 });
				} catch {

				}
			}
		}
		return ret;
	};
	Reflect.set(proto, SPAWN_STATE, state);
	return state.sessions;
}

export function startDescendantSampler(
	scope: Scope,
	pollMs = 1000,
): { known: Map<number, string>; timer: NodeJS.Timeout } {
	const known = new Map<number, string>();
	const timer = setInterval(() => {
		for (const [p, st] of descendantsIn(snapshot(), process.pid, scope)) known.set(p, st);
	}, pollMs);
	timer.unref?.();
	return { known, timer };
}

export default function () {
	const expected = Number(process.env[PARENT_PID_ENV]);
	if (!Number.isInteger(expected) || expected <= 1) return;
	const tempDir = process.env[TEMP_DIR_ENV] || undefined;
	const tag = process.env[TAG_ENV] || undefined;
	const sessions = recordSpawns(tempDir ? path.join(tempDir, SESSIONS_FILE_NAME) : undefined);
	const sessionStarts = spawnStarts();
	const scope: Scope = { tag, sessions, sessionStarts };
	const sampler = startDescendantSampler(scope);
	startParentGuard(expected, tempDir, () => {
		clearInterval(sampler.timer);
		const snap = snapshot();
		const known = new Map(sampler.known);
		for (const [p, st] of descendantsIn(snap, process.pid, scope)) known.set(p, st);
		reapSync([], known, 3000, sessions, sessionStarts);
		process.kill(process.pid, "SIGTERM");
		const hard = setTimeout(() => {
			try {
				process.kill(-process.pid, "SIGKILL");
			} catch {
				process.kill(process.pid, "SIGKILL");
			}
		}, 5000);
		hard.unref?.();
	});
}
