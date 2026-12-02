import type { Timeouts } from "./config.ts";

export type DeepReadonly<T> = T extends readonly (infer U)[]
	? readonly DeepReadonly<U>[]
	: T extends object
		? { readonly [K in keyof T]: DeepReadonly<T[K]> }
		: T;

export type TaskStatus = "ok" | "failed" | "aborted" | "load-failure" | `timeout:${keyof Timeouts}`;

export interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
	incomplete?: true;
}

export function emptyUsage(): UsageStats {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };
}

export function markIncomplete(usage: UsageStats): UsageStats {
	return { ...usage, incomplete: true };
}

export function sumUsage(items: readonly UsageStats[]): UsageStats {
	const total = items.reduce(
		(t, u): UsageStats => ({
			input: t.input + u.input,
			output: t.output + u.output,
			cacheRead: t.cacheRead + u.cacheRead,
			cacheWrite: t.cacheWrite + u.cacheWrite,
			cost: t.cost + u.cost,
			contextTokens: 0,
			turns: t.turns + u.turns,
		}),
		emptyUsage(),
	);
	return items.some((u) => u.incomplete) ? markIncomplete(total) : total;
}

export type DisplayItem =
	| { type: "text"; text: string }
	| { type: "toolCall"; name: string; args: Record<string, unknown> };

export interface TaskRequest {
	agent: string;
	task: string;
	cwd?: string;
	model?: string;
}

export interface TaskResult {
	index: number;
	agent: string;
	task: string;
	status: TaskStatus;
	exitCode: number | null;
	elapsedMs: number;
	usage: UsageStats;
	model?: string;

	retainedText: string;
	retainedTruncated: boolean;
	displayItems: DisplayItem[];
	stderr: string;
	error?: string;
	cwd?: string;
	viaAllowlist: boolean;
	forcedNoContextFiles: boolean;
	skillPaths: string[];
	extensionPaths: string[];
	toolProvenance: Record<string, string>;
	cliBinaries: Record<string, string>;
	envPins: Record<string, string>;
	provenanceNotes: string[];

	lastEventAt: number;
	running: boolean;
}
