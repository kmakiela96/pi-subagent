import * as fs from "node:fs";
import { ChildProcess } from "node:child_process";
import * as path from "node:path";
import { removeOwnedBudgetDir } from "./process/budget-paths.ts";
import { REAP_GRACE_MS, reapAll } from "./process/lifecycle.ts";
import { ancestorTagsIn, descendantsIn, reapSync, type Scope, snapshot, startOf } from "./process/tree.ts";
import { bestEffort } from "./shared/best-effort.ts";
import type { BudgetHandle } from "./shared/nesting.ts";

import { NESTING_ENV, PARENT_PID_ENV, SESSIONS_FILE_NAME, TAG_ENV, TEMP_DIR_ENV } from "./shared/env.ts";

export function parentGone(expected: number, ppid: number = process.ppid): boolean {
	if (ppid !== expected) return true;
	try {
		process.kill(expected, 0);
		return false;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "ESRCH";
	}
}

export function ownerGone(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return false;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "ESRCH";
	}
}

export function reclaimBudgetDir(handle: BudgetHandle | undefined, ownerPid: number, gone: (pid: number) => boolean = ownerGone): boolean {
	if (!handle || !gone(ownerPid)) return false;
	return removeOwnedBudgetDir(handle.socketPath, ownerPid);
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
		if (tempDir) bestEffort("the temp directory may already be gone", () => fs.rmSync(tempDir, { recursive: true, force: true }));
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
				const file = state.file;
				bestEffort("the sessions file is advisory", () =>
					fs.appendFileSync(file, start === undefined ? `${pid}\n` : `${pid}\t${start}\n`, { mode: 0o600 }),
				);
			}
		}
		return ret;
	};
	Reflect.set(proto, SPAWN_STATE, state);
	return state.sessions;
}

export function startDescendantSampler(
	scope: Scope,
	ancestorTags: Set<string> = new Set(),
	pollMs = 1000,
): { known: Map<number, string>; timer: NodeJS.Timeout } {
	const known = new Map<number, string>();
	const timer = setInterval(() => {
		const snap = snapshot();
		for (const t of ancestorTagsIn(snap, process.ppid)) ancestorTags.add(t);
		for (const [p, st] of descendantsIn(snap, process.pid, { ...scope, knownStarts: known })) known.set(p, st);
	}, pollMs);
	timer.unref?.();
	return { known, timer };
}

export const REAP_TREE_GRACE_MS = 3000;
export const REAP_OWN_GRACE_MS = 1000;
export const SNAPSHOT_WORST_MS = 8000;
export const HARD_KILL_MS = REAP_TREE_GRACE_MS + REAP_OWN_GRACE_MS + REAP_GRACE_MS + SNAPSHOT_WORST_MS;

export default function () {
	const expected = Number(process.env[PARENT_PID_ENV]);
	if (!Number.isInteger(expected) || expected <= 1) return;
	const tempDir = process.env[TEMP_DIR_ENV] || undefined;
	const tag = process.env[TAG_ENV] || undefined;
	let budgetHandle: BudgetHandle | undefined;
	if (process.env[NESTING_ENV]) {
		import("./shared/nesting.ts").then(
			(m) => {
				budgetHandle = m.budgetHandleFromEnv(process.env);
			},
			() => undefined,
		);
	}
	const sessions = recordSpawns(tempDir ? path.join(tempDir, SESSIONS_FILE_NAME) : undefined);
	const sessionStarts = spawnStarts();
	const ancestorTags = ancestorTagsIn(snapshot(), process.ppid);
	const scope: Scope = { tag, sessions, sessionStarts, excludeTags: ancestorTags };
	const sampler = startDescendantSampler(scope, ancestorTags);
	startParentGuard(expected, tempDir, () => {
		clearInterval(sampler.timer);
		bestEffort("tree reaping must not skip the final self-kill", () => {
			const snap = snapshot();
			const known = new Map(sampler.known);
			for (const [p, st] of descendantsIn(snap, process.pid, { ...scope, knownStarts: sampler.known })) known.set(p, st);
			reapSync([], known, REAP_TREE_GRACE_MS, sessions, sessionStarts);
		});
		bestEffort("own teardown must not skip the final self-kill", () => reapAll(REAP_OWN_GRACE_MS));
		bestEffort("budget directory removal is best effort", () => reclaimBudgetDir(budgetHandle, expected));
		process.kill(process.pid, "SIGTERM");
		const hard = setTimeout(() => {
			bestEffort("fall back to killing only this process", () => {
				try {
					process.kill(-process.pid, "SIGKILL");
				} catch {
					process.kill(process.pid, "SIGKILL");
				}
			});
		}, HARD_KILL_MS);
		hard.unref?.();
	});
}
