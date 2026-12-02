import * as fs from "node:fs";
import { bestEffort } from "../shared/best-effort.ts";
import { descendantsIn, liveSessions, reapSync, type Scope, type Snapshot, sessionsLedIn, snapshot, snapshotAsync, survivorsIn } from "./tree.ts";

export const REAP_GRACE_MS = 2000;
const SAMPLE_MS = 1000;

interface LiveChild {
	tag?: string;
	sessionsFile?: string;
	sessions: Set<number>;
	starts: Map<number, string>;
	dropped: Set<string>;
	emptyOnce: Set<number>;
	known: Map<number, string>;
}

const live = new Map<number, LiveChild>();
const strays = new Map<number, string>();
const straySessions = new Set<number>();
const straySessionStarts = new Map<number, string>();
const tempDirs = new Set<string>();
const teardowns = new Set<() => void>();
let installed = false;
let sampler: NodeJS.Timeout | null = null;
let sampling = false;

const SIGNALS: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

const HANDLER_STATE = Symbol.for("pi-subagent.lifecycle-handlers");

function sharedHandlers(): Set<(...a: unknown[]) => void> {
	const g = globalThis as unknown as Record<symbol, unknown>;
	const existing = g[HANDLER_STATE];
	if (existing instanceof Set) return existing as Set<(...a: unknown[]) => void>;
	const created = new Set<(...a: unknown[]) => void>();
	g[HANDLER_STATE] = created;
	return created;
}

function removeDir(dir: string): void {
	try {
		fs.rmSync(dir, { recursive: true, force: true });
	} catch {

	}
}

export interface SessionEntry {
	sid: number;
	start?: string;
}

export function readSessionEntries(file: string | undefined): SessionEntry[] {
	if (!file) return [];
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return [];
	}
	const out: SessionEntry[] = [];
	for (const line of text.split("\n")) {
		const tab = line.indexOf("\t");
		const idPart = tab === -1 ? line : line.slice(0, tab);
		const start = tab === -1 ? "" : line.slice(tab + 1).trim();
		const n = Number(idPart.trim());
		if (Number.isInteger(n) && n > 1) out.push(start ? { sid: n, start } : { sid: n });
	}
	return out;
}

export function readSessionsFile(file: string | undefined): number[] {
	return readSessionEntries(file).map((e) => e.sid);
}

function refreshSessions(child: LiveChild): void {
	for (const e of readSessionEntries(child.sessionsFile)) {
		if (child.dropped.has(`${e.sid}\t${e.start ?? ""}`)) continue;
		child.sessions.add(e.sid);
		if (e.start !== undefined) child.starts.set(e.sid, e.start);
	}
}

function scopeOf(child: LiveChild): Scope {
	return { tag: child.tag, sessions: child.sessions, sessionStarts: child.starts };
}

function absorb(snap: Snapshot, pid: number, child: LiveChild): void {
	refreshSessions(child);
	const note = (s: number) => {
		child.sessions.add(s);
		const st = snap.get(s)?.start;
		if (st !== undefined) child.starts.set(s, st);
	};
	if (snap.get(pid)?.sid === pid) note(pid);
	for (const [p, s] of descendantsIn(snap, pid, scopeOf(child))) child.known.set(p, s);
	for (const s of sessionsLedIn(snap, child.known.keys())) note(s);
}

function applySample(snap: Snapshot): void {
	if (snap.size === 0) return;
	for (const [pid, child] of live) {
		absorb(snap, pid, child);
		const alive = survivorsIn(snap, child.known);
		for (const p of [...child.known.keys()]) if (!alive.has(p)) child.known.delete(p);
		const keep = liveSessions(snap, child.sessions);
		for (const s of [...child.sessions]) {
			if (keep.has(s)) {
				child.emptyOnce.delete(s);
				continue;
			}
			if (!child.emptyOnce.has(s)) {
				child.emptyOnce.add(s);
				continue;
			}
			child.dropped.add(`${s}\t${child.starts.get(s) ?? ""}`);
			child.sessions.delete(s);
			child.starts.delete(s);
			child.emptyOnce.delete(s);
		}
	}
	for (const [p, s] of descendantsIn(snap, -1, { sessions: straySessions, sessionStarts: straySessionStarts })) strays.set(p, s);
	const aliveStrays = survivorsIn(snap, strays);
	for (const p of [...strays.keys()]) if (!aliveStrays.has(p)) strays.delete(p);
	const keep = liveSessions(snap, straySessions);
	for (const s of [...straySessions]) {
		if (!keep.has(s)) {
			straySessions.delete(s);
			straySessionStarts.delete(s);
		}
	}
}

function idle(): boolean {
	return live.size === 0 && strays.size === 0 && straySessions.size === 0;
}

export function sample(): void {
	if (idle()) return;
	applySample(snapshot());
}

export async function sampleAsync(): Promise<void> {
	if (idle()) return;
	applySample(await snapshotAsync());
}

function ensureSampler(): void {
	if (sampler) return;
	sampler = setInterval(() => {
		if (sampling) return;
		sampling = true;
		sampleAsync()
			.catch(() => {})
			.finally(() => {
				sampling = false;
				if (idle() && sampler) {
					clearInterval(sampler);
					sampler = null;
				}
			});
	}, SAMPLE_MS);
	sampler.unref?.();
}

export function knownDescendants(pid: number): Map<number, string> {
	return new Map(live.get(pid)?.known ?? []);
}

export function isTracked(pid: number): boolean {
	return live.has(pid);
}

export function scopeFor(pid: number): Scope {
	const child = live.get(pid);
	if (!child) return {};
	refreshSessions(child);
	return { tag: child.tag, sessions: [...child.sessions], sessionStarts: new Map(child.starts) };
}

export function addStrays(known: Map<number, string>, sessions: Iterable<number> = [], sessionStarts: ReadonlyMap<number, string> = new Map()): void {
	for (const [p, s] of known) strays.set(p, s);
	for (const s of sessions) {
		straySessions.add(s);
		const st = sessionStarts.get(s);
		if (st !== undefined) straySessionStarts.set(s, st);
	}
	if (strays.size || straySessions.size) ensureSampler();
}

export function removeStrays(known: Iterable<number>): void {
	for (const p of known) strays.delete(p);
}

export function reapAll(graceMs: number = REAP_GRACE_MS): void {
	const roots = [...live].map(([pid, c]) => {
		refreshSessions(c);
		return { pid, scope: scopeOf(c), known: c.known };
	});
	live.clear();
	const s = new Map(strays);
	const ss = [...straySessions];
	const starts = new Map(straySessionStarts);
	strays.clear();
	straySessions.clear();
	straySessionStarts.clear();
	if (roots.length || s.size || ss.length) reapSync(roots, s, graceMs, ss, starts);
	for (const fn of [...teardowns]) {
		bestEffort("one failing teardown must not stop the remaining reaping", fn);
	}
	teardowns.clear();
	for (const dir of tempDirs) removeDir(dir);
	tempDirs.clear();
}

function onSignal(sig: NodeJS.Signals): void {
	reapAll();
	const all = sharedHandlers();
	const others = process.listeners(sig).filter((l) => !all.has(l as (...a: unknown[]) => void));
	if (others.length === 0) {
		for (const s of SIGNALS) for (const h of all) process.removeListener(s, h);
		process.kill(process.pid, sig);
	}
}

const handlers = new Map<NodeJS.Signals, () => void>(SIGNALS.map((s) => [s, () => onSignal(s)]));

function install(): void {
	if (installed) return;
	installed = true;
	process.on("exit", () => reapAll());
	const all = sharedHandlers();
	for (const s of SIGNALS) {
		const h = handlers.get(s)!;
		all.add(h);
		process.on(s, h);
	}
}

export function trackTempDir(dir: string): void {
	install();
	tempDirs.add(dir);
}

export function trackTeardown(fn: () => void): () => void {
	install();
	teardowns.add(fn);
	return () => {
		teardowns.delete(fn);
	};
}

export function untrackTempDir(dir: string): void {
	tempDirs.delete(dir);
}

export function trackChild(pid: number, tag?: string, sessionsFile?: string): void {
	install();
	live.set(pid, { tag, sessionsFile, sessions: new Set(), starts: new Map(), dropped: new Set(), emptyOnce: new Set(), known: new Map() });
	ensureSampler();
}

export function untrackChild(pid: number): void {
	const child = live.get(pid);
	if (!child) return;
	const snap = snapshot();
	absorb(snap, pid, child);
	live.delete(pid);
	addStrays(survivorsIn(snap, child.known), liveSessions(snap, child.sessions), child.starts);
}

export function trackedChildCount(): number {
	return live.size;
}
