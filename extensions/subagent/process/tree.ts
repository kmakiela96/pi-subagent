import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";

import { TAG_ENV } from "../shared/env.ts";

export interface ProcInfo {
	ppid: number;
	start: string;
	zombie: boolean;
	sid?: number;
	tags: string[];
}

export type Snapshot = Map<number, ProcInfo>;

export interface Scope {
	tag?: string;
	sessions?: Iterable<number>;
	sessionStarts?: ReadonlyMap<number, string>;
	excludeTags?: Iterable<string>;
	knownStarts?: ReadonlyMap<number, string>;
}

const DARWIN_SYS_GETSID = 310;
const GETSID_PERL = `$| = 1; while (my $p = <STDIN>) { chomp $p; my $s = syscall(${DARWIN_SYS_GETSID}, $p + 0); print "$p $s\n"; }`;
const GETSID_PY = "import os,sys\nfor l in sys.stdin:\n p=int(l)\n try: print(p, os.getsid(p))\n except OSError: print(p, -1)";

interface RunOptions {
	input?: string;
	maxBuffer: number;
	env?: NodeJS.ProcessEnv;
}

function helperEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const { [TAG_ENV]: _tag, ...rest } = env;
	return rest;
}

function runSync(cmd: string, args: string[], opts: RunOptions): string | null {
	try {
		return execFileSync(cmd, args, { ...opts, env: helperEnv(opts.env), encoding: "utf8", timeout: 2000 });
	} catch {
		return null;
	}
}

function runAsync(cmd: string, args: string[], opts: RunOptions): Promise<string | null> {
	return new Promise((resolve) => {
		const { input, env, ...rest } = opts;
		try {
			const child = execFile(cmd, args, { ...rest, env: helperEnv(env), encoding: "utf8", timeout: 2000 }, (err, stdout) => {
				resolve(err ? null : stdout);
			});
			child.stdin?.on("error", () => {});
			child.stdin?.end(input ?? "");
		} catch {
			resolve(null);
		}
	});
}

const GETSID_ATTEMPTS: Array<[string, string[]]> = [
	["perl", ["-e", GETSID_PERL]],
	["python3", ["-c", GETSID_PY]],
];

function parseGetsid(text: string): Map<number, number> {
	const out = new Map<number, number>();
	for (const line of text.split("\n")) {
		const m = line.match(/^(\d+) (-?\d+)$/);
		if (m && Number(m[2]) > 0) out.set(Number(m[1]), Number(m[2]));
	}
	return out;
}

function getsidMany(pids: number[]): Map<number, number> {
	if (pids.length === 0) return new Map();
	const input = pids.join("\n") + "\n";
	for (const [cmd, args] of GETSID_ATTEMPTS) {
		const text = runSync(cmd, args, { input, maxBuffer: 64 * 1024 * 1024 });
		if (text !== null) return parseGetsid(text);
	}
	return new Map();
}

async function getsidManyAsync(pids: number[]): Promise<Map<number, number>> {
	if (pids.length === 0) return new Map();
	const input = pids.join("\n") + "\n";
	for (const [cmd, args] of GETSID_ATTEMPTS) {
		const text = await runAsync(cmd, args, { input, maxBuffer: 64 * 1024 * 1024 });
		if (text !== null) return parseGetsid(text);
	}
	return new Map();
}

const TAG_RE = new RegExp(`(?:^|\\s|\\0)${TAG_ENV}=([A-Za-z0-9-]+)`, "g");

function tagsIn(text: string): string[] {
	const out: string[] = [];
	for (const m of text.matchAll(TAG_RE)) out.push(m[1]);
	return out;
}

export function tagsInPsLine(full: string, command: string | undefined): string[] {
	if (command !== undefined && full.startsWith(command)) return tagsIn(full.slice(command.length));
	return tagsIn(full).slice(-1);
}

function parseProcEntry(stat: string, environ: string | null): ProcInfo {
	const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	return {
		ppid: Number(fields[1]),
		start: fields[19],
		zombie: fields[0] === "Z",
		sid: Number(fields[3]) > 0 ? Number(fields[3]) : undefined,
		tags: environ === null ? [] : tagsIn(environ),
	};
}

function snapshotLinux(): Snapshot {
	const snap: Snapshot = new Map();
	let entries: string[];
	try {
		entries = fs.readdirSync("/proc");
	} catch {
		return snap;
	}
	for (const e of entries) {
		if (!/^\d+$/.test(e)) continue;
		try {
			const stat = fs.readFileSync(`/proc/${e}/stat`, "utf8");
			let environ: string | null = null;
			try {
				environ = fs.readFileSync(`/proc/${e}/environ`, "utf8");
			} catch {
				environ = null;
			}
			snap.set(Number(e), parseProcEntry(stat, environ));
		} catch {
			continue;
		}
	}
	return snap;
}

async function snapshotLinuxAsync(): Promise<Snapshot> {
	const snap: Snapshot = new Map();
	let entries: string[];
	try {
		entries = await fs.promises.readdir("/proc");
	} catch {
		return snap;
	}
	for (const e of entries) {
		if (!/^\d+$/.test(e)) continue;
		try {
			const stat = await fs.promises.readFile(`/proc/${e}/stat`, "utf8");
			let environ: string | null = null;
			try {
				environ = await fs.promises.readFile(`/proc/${e}/environ`, "utf8");
			} catch {
				environ = null;
			}
			snap.set(Number(e), parseProcEntry(stat, environ));
		} catch {
			continue;
		}
	}
	return snap;
}

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w{3} \w{3}\s+\d+ \d\d:\d\d:\d\d \d{4})\s?(.*)$/;
const PS_ARGS = ["-A", "-ww", "-E", "-o", "pid=,ppid=,stat=,lstart=,command="];
const PS_PLAIN_ARGS = ["-A", "-ww", "-o", "pid=,command="];
const psOptions = (): RunOptions => ({ maxBuffer: 256 * 1024 * 1024, env: { ...process.env, LC_ALL: "C", LANG: "C" } });

const PLAIN_LINE = /^\s*(\d+) (.*)$/;

export function parsePlainCommands(out: string | null): Map<number, string> {
	const commands = new Map<number, string>();
	for (const line of (out ?? "").split("\n")) {
		const m = line.match(PLAIN_LINE);
		if (m) commands.set(Number(m[1]), m[2]);
	}
	return commands;
}

export function parsePs(out: string, commands: ReadonlyMap<number, string> = new Map()): Snapshot {
	const snap: Snapshot = new Map();
	for (const line of out.split("\n")) {
		const m = line.match(PS_LINE);
		if (!m) continue;
		snap.set(Number(m[1]), { ppid: Number(m[2]), start: m[4], zombie: m[3].startsWith("Z"), tags: tagsInPsLine(m[5], commands.get(Number(m[1]))) });
	}
	return snap;
}

function applySids(snap: Snapshot, sids: Map<number, number>): Snapshot {
	for (const [pid, sid] of sids) {
		const info = snap.get(pid);
		if (info) info.sid = sid;
	}
	return snap;
}

function snapshotPs(): Snapshot {
	const out = runSync("ps", PS_ARGS, psOptions());
	if (out === null) return new Map();
	const snap = parsePs(out, parsePlainCommands(runSync("ps", PS_PLAIN_ARGS, psOptions())));
	return applySids(snap, getsidMany([...snap.keys()]));
}

async function snapshotPsAsync(): Promise<Snapshot> {
	const out = await runAsync("ps", PS_ARGS, psOptions());
	if (out === null) return new Map();
	const snap = parsePs(out, parsePlainCommands(await runAsync("ps", PS_PLAIN_ARGS, psOptions())));
	return applySids(snap, await getsidManyAsync([...snap.keys()]));
}

export function snapshot(): Snapshot {
	return process.platform === "linux" ? snapshotLinux() : snapshotPs();
}

export function snapshotAsync(): Promise<Snapshot> {
	return process.platform === "linux" ? snapshotLinuxAsync() : snapshotPsAsync();
}

export function startOf(pid: number): string | undefined {
	if (process.platform === "linux") {
		try {
			return parseProcEntry(fs.readFileSync(`/proc/${pid}/stat`, "utf8"), null).start;
		} catch {
			return undefined;
		}
	}
	const out = runSync("ps", ["-o", "lstart=", "-p", String(pid)], { maxBuffer: 64 * 1024, env: { ...process.env, LC_ALL: "C", LANG: "C" } });
	const text = out?.trim();
	return text ? text : undefined;
}

export function descendantsIn(snap: Snapshot, root: number, scope: Scope = {}): Map<number, string> {
	const children = new Map<number, number[]>();
	const members = new Map<number, number[]>();
	for (const [pid, info] of snap) {
		const list = children.get(info.ppid);
		if (list) list.push(pid);
		else children.set(info.ppid, [pid]);
		if (info.sid !== undefined) {
			const m = members.get(info.sid);
			if (m) m.push(pid);
			else members.set(info.sid, [pid]);
		}
	}
	const ownSid = root === process.pid ? undefined : snap.get(process.pid)?.sid;
	const result = new Map<number, string>();
	const seen = new Set<number>([root, process.pid]);
	const sessionsDone = new Set<number>();
	const queue: number[] = [root];
	const add = (pid: number) => {
		if (seen.has(pid)) return;
		seen.add(pid);
		const info = snap.get(pid);
		if (!info) return;
		result.set(pid, info.start);
		queue.push(pid);
	};
	const addSession = (sid: number) => {
		if (sid <= 1 || sid === ownSid || sessionsDone.has(sid)) return;
		sessionsDone.add(sid);
		for (const p of members.get(sid) ?? []) add(p);
	};
	if (scope.tag) for (const [pid, info] of snap) if (info.tags.includes(scope.tag)) add(pid);
	for (const sid of scope.sessions ?? []) {
		const want = scope.sessionStarts?.get(sid);
		const leader = snap.get(sid);
		if (want !== undefined && leader && leader.start !== want) continue;
		addSession(sid);
	}
	while (queue.length) {
		const cur = queue.shift()!;
		const info = snap.get(cur);
		if (info?.sid === cur) addSession(cur);
		for (const c of children.get(cur) ?? []) add(c);
	}
	if (scope.tag) {
		const reached = ppidDescent(children, root, process.pid);
		const excluded = new Set<string>(scope.excludeTags ?? []);
		for (const [pid, start] of tagClosureIn(snap, reached, scope.tag, excluded, new Set(seen), scope.knownStarts)) {
			seen.add(pid);
			result.set(pid, start);
		}
	}
	return result;
}

const MAX_CLOSURE_ROUNDS = 16;
const MAX_ANCESTOR_HOPS = 64;

function ppidDescent(children: ReadonlyMap<number, number[]>, root: number, self: number): number[] {
	const out: number[] = [];
	const visited = new Set<number>([root, self]);
	const queue = [root];
	while (queue.length) {
		for (const c of children.get(queue.shift()!) ?? []) {
			if (visited.has(c)) continue;
			visited.add(c);
			out.push(c);
			queue.push(c);
		}
	}
	return out;
}

export function ancestorTagsIn(snap: Snapshot, pid: number): Set<string> {
	const out = new Set<string>();
	let cur = pid;
	for (let hop = 0; hop < MAX_ANCESTOR_HOPS && cur > 1; hop++) {
		const info = snap.get(cur);
		if (!info) break;
		for (const t of info.tags) out.add(t);
		cur = info.ppid;
	}
	return out;
}

export function tagClosureIn(
	snap: Snapshot,
	reached: Iterable<number>,
	scopeTag: string | undefined,
	excluded: ReadonlySet<string>,
	have: ReadonlySet<number> = new Set(),
	knownStarts?: ReadonlyMap<number, string>,
): Map<number, string> {
	const added = new Map<number, string>();
	if (scopeTag === undefined) return added;
	const children = new Map<number, number[]>();
	for (const [pid, info] of snap) {
		const list = children.get(info.ppid);
		if (list) list.push(pid);
		else children.set(info.ppid, [pid]);
	}
	const usable = (pid: number): boolean => {
		const info = snap.get(pid);
		if (!info || info.zombie || pid === process.pid) return false;
		const known = knownStarts?.get(pid);
		return known === undefined || known === info.start;
	};
	const visited = new Set<number>();
	let frontier: number[] = [];
	for (const pid of reached) {
		if (usable(pid) && !visited.has(pid)) {
			visited.add(pid);
			frontier.push(pid);
		}
	}
	const tags = new Set<string>([scopeTag, ...excluded]);
	for (let round = 0; round < MAX_CLOSURE_ROUNDS && frontier.length > 0; round++) {
		const fresh = new Set<string>();
		for (const pid of frontier) for (const t of snap.get(pid)?.tags ?? []) if (!tags.has(t)) fresh.add(t);
		if (fresh.size === 0) break;
		for (const t of fresh) tags.add(t);
		const next: number[] = [];
		const queue: number[] = [];
		for (const [pid, info] of snap) {
			if (visited.has(pid) || !usable(pid) || !info.tags.some((t) => fresh.has(t))) continue;
			visited.add(pid);
			next.push(pid);
			queue.push(pid);
		}
		while (queue.length) {
			for (const c of children.get(queue.shift()!) ?? []) {
				if (visited.has(c) || !usable(c)) continue;
				visited.add(c);
				next.push(c);
				queue.push(c);
			}
		}
		for (const pid of next) {
			const info = snap.get(pid);
			if (info && !have.has(pid)) added.set(pid, info.start);
		}
		frontier = next;
	}
	return added;
}

export function sessionsLedIn(snap: Snapshot, pids: Iterable<number>): number[] {
	const out: number[] = [];
	for (const p of pids) if (snap.get(p)?.sid === p) out.push(p);
	return out;
}

export function liveSessions(snap: Snapshot, sessions: Iterable<number>): Set<number> {
	const present = new Set<number>();
	for (const info of snap.values()) if (info.sid !== undefined) present.add(info.sid);
	const out = new Set<number>();
	for (const s of sessions) if (present.has(s)) out.add(s);
	return out;
}

export function sameProcess(snap: Snapshot, pid: number, start: string): boolean {
	const info = snap.get(pid);
	return !!info && !info.zombie && info.start === start;
}

export function runningIn(snap: Snapshot, pid: number): boolean {
	const info = snap.get(pid);
	return !!info && !info.zombie;
}

export function survivorsIn(snap: Snapshot, known: Map<number, string>): Map<number, string> {
	const out = new Map<number, string>();
	for (const [pid, start] of known) if (sameProcess(snap, pid, start)) out.set(pid, start);
	return out;
}

export function signalKnown(known: Map<number, string>, sig: NodeJS.Signals, snap: Snapshot = snapshot()): void {
	for (const [pid, start] of known) {
		if (!sameProcess(snap, pid, start)) continue;
		try {
			process.kill(pid, sig);
		} catch {

		}
	}
}

export function signalGroup(pid: number, sig: NodeJS.Signals): boolean {
	try {
		process.kill(-pid, sig);
		return true;
	} catch {
		return false;
	}
}

const sleepCell = new Int32Array(new SharedArrayBuffer(4));
export function sleepSync(ms: number): void {
	Atomics.wait(sleepCell, 0, 0, ms);
}

export function rootsSurvivingIn<R extends { pid: number }>(snap: Snapshot, roots: readonly R[], starts: Map<number, string>): R[] {
	return roots.filter((r) => {
		const start = starts.get(r.pid);
		return start !== undefined && sameProcess(snap, r.pid, start);
	});
}

export function reapSync(
	roots: Array<{ pid: number; scope?: Scope; known?: Map<number, string> }>,
	strays: Map<number, string>,
	graceMs: number,
	straySessions: Iterable<number> = [],
	straySessionStarts: ReadonlyMap<number, string> = new Map(),
): void {
	const snap = snapshot();
	const known = new Map(strays);
	const strayScope: Scope = { sessions: [...straySessions], sessionStarts: straySessionStarts };
	const collectStrays = (now: Snapshot) => {
		for (const [p, s] of descendantsIn(now, -1, strayScope)) known.set(p, s);
	};
	collectStrays(snap);
	const rootStarts = new Map<number, string>();
	for (const r of roots) {
		const info = snap.get(r.pid);
		if (info && !info.zombie) rootStarts.set(r.pid, info.start);
	}
	const blindStart = snap.size === 0;
	const unseen = blindStart ? roots.filter((r) => !rootStarts.has(r.pid)) : [];
	for (const r of roots) {
		for (const [p, s] of r.known ?? []) known.set(p, s);
		for (const [p, s] of descendantsIn(snap, r.pid, r.scope)) known.set(p, s);
	}
	for (const r of roots) if (rootStarts.has(r.pid) || blindStart) signalGroup(r.pid, "SIGTERM");
	signalKnown(known, "SIGTERM", snap);
	const deadline = Date.now() + graceMs;
	let last = snap;
	for (;;) {
		const now = snapshot();
		const blind = now.size === 0;
		if (!blind) {
			last = now;
			for (const r of roots) for (const [p, s] of descendantsIn(now, r.pid, r.scope)) known.set(p, s);
			collectStrays(now);
		}
		const view = blind ? last : now;
		const left = survivorsIn(view, known);
		const rootsLeft = blind ? roots.filter((r) => rootStarts.has(r.pid)) : rootsSurvivingIn(now, roots, rootStarts);
		const unseenLeft = unseen.filter((r) => blind || runningIn(now, r.pid));
		if (!blind && left.size === 0 && rootsLeft.length === 0 && unseenLeft.length === 0) return;
		if (Date.now() >= deadline) {
			for (const r of rootsLeft) signalGroup(r.pid, "SIGKILL");
			for (const r of unseenLeft) signalGroup(r.pid, "SIGKILL");
			signalKnown(left, "SIGKILL", view);
			return;
		}
		sleepSync(100);
	}
}
