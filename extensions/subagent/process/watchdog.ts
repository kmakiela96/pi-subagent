import type { Timeouts } from "../shared/config.ts";
import { addStrays, isTracked, knownDescendants, removeStrays, scopeFor } from "./lifecycle.ts";
import { descendantsIn, type Scope, sessionsLedIn, signalGroup, signalKnown, type Snapshot, snapshotAsync, survivorsIn } from "./tree.ts";

export const POSIX_ONLY_MESSAGE =
	"subagent dispatch is POSIX-only in this release: stalled children are reaped by process group, which Windows does not support";

export function isSupportedPlatform(): boolean {
	return process.platform !== "win32";
}

function defaultSchedule(tick: () => void, ms: number): NodeJS.Timeout {
	const timer = setInterval(tick, ms);
	timer.unref?.();
	return timer;
}

export type BudgetName = keyof Timeouts;

interface InFlight {
	startedAt: number;
	lastUpdateAt: number;
}

export class Watchdog {
	private readonly inFlight = new Map<string, InFlight>();
	private lastEventAt = Date.now();
	private timer: NodeJS.Timeout | null = null;
	private fired: BudgetName | null = null;
	private stopped = false;

	private readonly timeouts: Timeouts;
	private readonly onExpire: (budget: BudgetName) => void;
	private readonly now: () => number;

	constructor(
		timeouts: Timeouts,
		onExpire: (budget: BudgetName) => void,
		now: () => number = Date.now,
		tickMs = 1000,
		schedule: ((tick: () => void, ms: number) => NodeJS.Timeout | null) | null = defaultSchedule,
	) {
		this.timeouts = timeouts;
		this.onExpire = onExpire;
		this.now = now;
		this.lastEventAt = this.now();
		this.timer = schedule ? schedule(() => this.tick(), tickMs) : null;
	}

	noteEvent(event: { type?: string; toolCallId?: string }): void {
		const t = this.now();
		this.lastEventAt = t;
		const id = event.toolCallId;
		switch (event.type) {
			case "tool_execution_start":
				if (id) this.inFlight.set(id, { startedAt: t, lastUpdateAt: t });
				break;
			case "tool_execution_update": {
				if (!id) break;
				const entry = this.inFlight.get(id);
				if (entry) entry.lastUpdateAt = t;
				else this.inFlight.set(id, { startedAt: t, lastUpdateAt: t });
				break;
			}
			case "tool_execution_end":
				if (id) this.inFlight.delete(id);
				break;
		}
	}

	idleFor(): number {
		return this.now() - this.lastEventAt;
	}

	get toolsInFlight(): number {
		return this.inFlight.size;
	}

	stop(): void {
		this.stopped = true;
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}

	private expire(budget: BudgetName): void {
		if (this.fired) return;
		this.fired = budget;
		this.stop();
		this.onExpire(budget);
	}

	tick(): void {
		if (this.fired || this.stopped) return;
		const t = this.now();

		for (const [, entry] of this.inFlight) {
			if (t - entry.lastUpdateAt >= this.timeouts.toolIdleMs) return this.expire("toolIdleMs");
			if (t - entry.startedAt >= this.timeouts.toolAbsoluteMs) return this.expire("toolAbsoluteMs");
		}

		if (this.inFlight.size === 0 && t - this.lastEventAt >= this.timeouts.idleMs) {
			return this.expire("idleMs");
		}
	}
}

export interface TerminateDeps {
	snapshot: () => Promise<Snapshot>;
	sleep: (ms: number) => Promise<void>;
}

const defaultTerminateDeps: TerminateDeps = {
	snapshot: snapshotAsync,
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

type RootState = "alive" | "dead" | "unknown";

export async function terminateGroup(
	pid: number,
	graceMs = 5000,
	tag?: string,
	deps: TerminateDeps = defaultTerminateDeps,
	abort?: AbortSignal,
): Promise<void> {
	const snap = await deps.snapshot();
	let rootStart = snap.get(pid)?.start;
	const adopt = snap.size === 0 || (!snap.has(pid) && isTracked(pid));
	const fromLifecycle = scopeFor(pid);
	const sessions = new Set<number>(fromLifecycle.sessions ?? []);
	const starts = new Map<number, string>(fromLifecycle.sessionStarts ?? []);
	const noteLed = (now: Snapshot, s: number) => {
		sessions.add(s);
		const st = now.get(s)?.start;
		if (st !== undefined) starts.set(s, st);
	};
	if (snap.get(pid)?.sid === pid) noteLed(snap, pid);
	const scope = (): Scope => {
		const f = scopeFor(pid);
		for (const s of f.sessions ?? []) sessions.add(s);
		for (const [s, st] of f.sessionStarts ?? []) starts.set(s, st);
		return { tag: tag ?? fromLifecycle.tag, sessions, sessionStarts: starts };
	};
	const tracked = knownDescendants(pid);
	const absorb = (now: Snapshot) => {
		for (const [p, st] of descendantsIn(now, pid, scope())) tracked.set(p, st);
		for (const s of sessionsLedIn(now, tracked.keys())) noteLed(now, s);
		addStrays(tracked, sessions, starts);
	};
	absorb(snap);
	const rootState = (now: Snapshot): RootState => {
		if (now.size === 0) return "unknown";
		const info = now.get(pid);
		if (!info) return isTracked(pid) ? "unknown" : "dead";
		if (info.zombie) return "dead";
		if (rootStart === undefined) {
			if (!adopt) return "dead";
			rootStart = info.start;
			return "alive";
		}
		return info.start === rootStart ? "alive" : "dead";
	};

	if (rootState(snap) !== "dead") signalGroup(pid, "SIGTERM");
	signalKnown(tracked, "SIGTERM", snap);

	const deadline = Date.now() + graceMs;
	const interval = Math.max(50, Math.min(250, Math.ceil(graceMs / 4)));
	for (;;) {
		await deps.sleep(interval);
		if (abort?.aborted) return;
		const now = await deps.snapshot();
		if (abort?.aborted) return;
		absorb(now);
		const survivors = survivorsIn(now, tracked);
		const state = rootState(now);
		if (state === "dead" && survivors.size === 0) {
			removeStrays(tracked.keys());
			return;
		}
		if (Date.now() >= deadline) {
			if (state !== "dead") signalGroup(pid, "SIGKILL");
			signalKnown(survivors, "SIGKILL", now);
			await deps.sleep(50);
			if (abort?.aborted) return;
			const fin = await deps.snapshot();
			absorb(fin);
			if (fin.size > 0) {
				const left = survivorsIn(fin, tracked);
				removeStrays([...tracked.keys()].filter((p) => !left.has(p)));
			}
			return;
		}
		if (state === "unknown") signalGroup(pid, "SIGTERM");
	}
}
