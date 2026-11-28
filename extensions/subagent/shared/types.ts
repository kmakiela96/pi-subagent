import type { Timeouts } from "./config.ts";

export type TaskStatus = "ok" | "failed" | "aborted" | "load-failure" | `timeout:${keyof Timeouts}`;

export interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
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
