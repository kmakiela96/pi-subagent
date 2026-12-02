import { MAX_DEPTH_CEILING } from "../shared/config.ts";
import { DISPATCHER_TOOL } from "../shared/names.ts";
import { classifyTool, type Classification } from "./escape-hatches.ts";

export interface DepthInput {
	readonly depth: number;
	readonly tools: readonly string[];
	readonly maxDepth: number;
	readonly exemptTools: readonly string[];
	readonly knownExtensionTools?: Readonly<Record<string, readonly string[]>>;
}

export type DepthViolation =
	| { readonly kind: "exceeds-max"; readonly depth: number; readonly limit: number }
	| { readonly kind: "dispatcher-needs-depth" }
	| { readonly kind: "depth-needs-dispatcher"; readonly depth: number }
	| { readonly kind: "escape-hatch"; readonly tool: string; readonly reason: string }
	| { readonly kind: "unknown-tool"; readonly tool: string };

function assertNever(x: never): never {
	throw new Error(`unhandled classification ${JSON.stringify(x)}`);
}

export function renderDepthViolation(v: DepthViolation): string {
	switch (v.kind) {
		case "exceeds-max":
			return (
				`depth ${v.depth} exceeds the supported maximum of ${v.limit}` +
				(v.limit < MAX_DEPTH_CEILING ? ` (maxDepth in the configuration)` : ` (nesting deeper than ${MAX_DEPTH_CEILING} level is not supported yet)`) +
				`. Ways forward: lower depth to ${v.limit} or less, or remove it`
			);
		case "dispatcher-needs-depth":
			return `tool "${DISPATCHER_TOOL}" (the dispatcher) requires depth above 0. Ways forward: set depth: 1, or remove "${DISPATCHER_TOOL}" from tools`;
		case "depth-needs-dispatcher":
			return `depth ${v.depth} requires the dispatcher tool "${DISPATCHER_TOOL}" in tools. Ways forward: add "${DISPATCHER_TOOL}" to tools, or remove depth`;
		case "escape-hatch":
			return `tool "${v.tool}" is an escape hatch (${v.reason}) and an agent with depth above 0 may not hold one, because it could launch a session that bypasses the budget and permission rules. Ways forward: remove "${v.tool}" from tools, or set depth to 0`;
		case "unknown-tool":
			return `tool "${v.tool}" is unknown, so it cannot be shown to lack an escape hatch, and an agent with depth above 0 may not hold one. Ways forward: remove "${v.tool}" from tools, list it in knownExtensionTools, or set depth to 0`;
	}
}

function toolViolation(c: Classification): readonly DepthViolation[] {
	switch (c.kind) {
		case "not-hatch":
		case "extension":
		case "dispatcher":
		case "write":
		case "index":
			return [];
		case "universal":
			return [{ kind: "escape-hatch", tool: c.tool, reason: c.reason }];
		case "unclassified":
			return [{ kind: "unknown-tool", tool: c.tool }];
		default:
			return assertNever(c.kind);
	}
}

export function checkDepthRules(input: DepthInput): readonly DepthViolation[] {
	const { depth, maxDepth, knownExtensionTools } = input;
	const tools = [...new Set(input.tools)];
	const exempt = new Set(input.exemptTools);
	const holds = tools.includes(DISPATCHER_TOOL);
	const toolChecks =
		depth > 0
			? tools
					.filter((t) => t !== DISPATCHER_TOOL && !exempt.has(t))
					.flatMap((t) => toolViolation(classifyTool(t, { restricted: true, knownExtensionTools })))
			: [];
	return [
		...(depth > maxDepth ? [{ kind: "exceeds-max", depth, limit: maxDepth } as const] : []),
		...(holds && depth <= 0 ? [{ kind: "dispatcher-needs-depth" } as const] : []),
		...(!holds && depth > 0 ? [{ kind: "depth-needs-dispatcher", depth } as const] : []),
		...toolChecks,
	];
}

export const DEADLINE_MARGIN_MS = 5_000;

export function effectiveDepth(declared: number, received: number): number {
	return Math.max(0, Math.min(declared, received));
}

export function depthReceivedByChildren(effective: number): number {
	return Math.max(0, effective - 1);
}

export function topLevelReceivedDepth(maxDepth: number): number {
	return Math.max(0, Math.min(maxDepth, MAX_DEPTH_CEILING));
}

export interface DeadlineTimestamps {
	readonly batchDeadline: number;
	readonly spawnAt: number;
}

export interface DeadlineDurations {
	readonly toolAbsoluteMs: number;
	readonly ownBatchMs: number;
}

export interface DeadlineBounds {
	readonly at: DeadlineTimestamps;
	readonly within: DeadlineDurations;
}

export function deadlineBounds(at: DeadlineTimestamps, within: DeadlineDurations): DeadlineBounds {
	return { at, within };
}

function earliestBound(b: DeadlineBounds): number {
	return Math.min(b.at.batchDeadline, b.at.spawnAt + b.within.toolAbsoluteMs, b.at.spawnAt + b.within.ownBatchMs);
}

export function childDeadline(b: DeadlineBounds): number {
	const bound = earliestBound(b);
	const remaining = Math.max(0, bound - b.at.spawnAt);
	return bound - Math.min(DEADLINE_MARGIN_MS, Math.floor(remaining / 10));
}
