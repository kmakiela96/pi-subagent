import { isRecord } from "../shared/guards.ts";
import { HEARTBEAT_KIND } from "../shared/names.ts";
import { emptyUsage, markIncomplete, sumUsage, type UsageStats } from "../shared/types.ts";

export interface NestedCall {
	readonly usage: UsageStats;
	readonly source: "heartbeat" | "final";
}

export interface NestedUsage extends NestedCall {
	readonly callId: string | undefined;
}

export type UsagePhase = { readonly phase: "running" } | { readonly phase: "ended"; readonly abnormal: boolean };

export interface MessageUsage {
	readonly input?: number;
	readonly output?: number;
	readonly cacheRead?: number;
	readonly cacheWrite?: number;
	readonly totalTokens?: number;
	readonly cost?: { readonly total?: number };
}

const UNATTRIBUTED_CALL = "";

function validAmount(v: unknown): v is number {
	return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER;
}

function amount(v: unknown): number {
	return validAmount(v) ? v : 0;
}

const AMOUNT_KEYS = ["input", "output", "cacheRead", "cacheWrite", "cost", "turns"] as const;

function parseRolledUsage(v: unknown): UsageStats {
	if (!isRecord(v)) return markIncomplete(emptyUsage());
	const u: UsageStats = {
		input: amount(v.input),
		output: amount(v.output),
		cacheRead: amount(v.cacheRead),
		cacheWrite: amount(v.cacheWrite),
		cost: amount(v.cost),
		contextTokens: 0,
		turns: amount(v.turns),
	};
	return v.incomplete === true || !AMOUNT_KEYS.every((k) => validAmount(v[k])) ? markIncomplete(u) : u;
}

export function usageFromDetails(details: unknown, ended: boolean): UsageStats | undefined {
	if (isRecord(details) && details.kind === HEARTBEAT_KIND) return parseRolledUsage(details.usage);
	if (isRecord(details) && Array.isArray(details.results)) return sumUsage(details.results.map((r) => parseRolledUsage(isRecord(r) ? r.usage : undefined)));
	return ended ? markIncomplete(emptyUsage()) : undefined;
}

export function nestedEntry(n: NestedUsage): readonly [string, NestedCall] {
	return n.callId === undefined ? [UNATTRIBUTED_CALL, { usage: markIncomplete(n.usage), source: n.source }] : [n.callId, { usage: n.usage, source: n.source }];
}

export function addMessageUsage(own: UsageStats, u: MessageUsage | undefined): UsageStats {
	const base = { ...own, turns: own.turns + 1 };
	if (!u) return base;
	return {
		...base,
		input: own.input + (u.input || 0),
		output: own.output + (u.output || 0),
		cacheRead: own.cacheRead + (u.cacheRead || 0),
		cacheWrite: own.cacheWrite + (u.cacheWrite || 0),
		cost: own.cost + (u.cost?.total || 0),
		contextTokens: u.totalTokens || own.contextTokens,
	};
}

export function combineUsage(own: UsageStats, calls: Iterable<NestedCall>, phase: UsagePhase): UsageStats {
	const list = [...calls];
	const nested = sumUsage(list.map((c) => c.usage));
	const ended = phase.phase === "ended";
	const lostCall = ended && list.some((c) => c.source === "heartbeat");
	const total: UsageStats = {
		input: own.input + nested.input,
		output: own.output + nested.output,
		cacheRead: own.cacheRead + nested.cacheRead,
		cacheWrite: own.cacheWrite + nested.cacheWrite,
		cost: own.cost + nested.cost,
		contextTokens: own.contextTokens,
		turns: own.turns + nested.turns,
	};
	return nested.incomplete || lostCall || (ended && phase.abnormal) ? markIncomplete(total) : total;
}
