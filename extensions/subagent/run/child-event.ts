import { isRecord } from "../shared/guards.ts";
import { emptyUsage } from "../shared/types.ts";
import { DISPATCHER_TOOL } from "../shared/names.ts";
import { usageFromDetails, type NestedUsage } from "./usage.ts";

export interface ChildUsage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	totalTokens?: number;
	cost?: { total?: number };
}

export interface ChildContentPart {
	type?: string;
	text?: unknown;
}

export interface ChildMessage {
	role?: string;
	usage?: ChildUsage;
	model?: string;
	errorMessage?: string;
	stopReason?: string;
	content?: ChildContentPart[];
}

export interface ChildEvent {
	nested?: NestedUsage;
	type?: string;
	toolCallId?: string;
	toolName?: string;
	args?: Record<string, unknown>;
	assistantMessageEvent?: { type?: string; delta?: unknown };
	message?: ChildMessage;
}

function str(v: unknown): string | undefined {
	return typeof v === "string" ? v : undefined;
}

function num(v: unknown): number | undefined {
	return typeof v === "number" ? v : undefined;
}

function parseUsage(v: unknown): ChildUsage | undefined {
	if (!isRecord(v)) return undefined;
	const cost = isRecord(v.cost) ? { total: num(v.cost.total) } : undefined;
	return {
		input: num(v.input),
		output: num(v.output),
		cacheRead: num(v.cacheRead),
		cacheWrite: num(v.cacheWrite),
		totalTokens: num(v.totalTokens),
		cost,
	};
}

function parseMessage(v: unknown): ChildMessage | undefined {
	if (!isRecord(v)) return undefined;
	const content = Array.isArray(v.content)
		? v.content.filter(isRecord).map((p): ChildContentPart => ({ type: str(p.type), text: p.text }))
		: undefined;
	return {
		role: str(v.role),
		usage: parseUsage(v.usage),
		model: str(v.model),
		errorMessage: str(v.errorMessage),
		stopReason: str(v.stopReason),
		content,
	};
}

function parseNested(parsed: Record<string, unknown>, type: string | undefined, toolName: string | undefined, callId: string | undefined): NestedUsage | undefined {
	if (toolName !== DISPATCHER_TOOL) return undefined;
	if (type === "tool_execution_update") {
		const usage = usageFromDetails(isRecord(parsed.partialResult) ? parsed.partialResult.details : undefined, false);
		return usage && { callId, usage, source: "heartbeat" };
	}
	if (type === "tool_execution_end") {
		const details = isRecord(parsed.result) ? parsed.result.details : undefined;
		if (parsed.isError === true && !isRecord(details)) return undefined;
		return { callId, usage: usageFromDetails(details, true) ?? emptyUsage(), source: "final" };
	}
	return undefined;
}

export function parseChildEvent(line: string): ChildEvent | undefined {
	if (!line.trim()) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null) return undefined;
	if (!isRecord(parsed)) return {};
	const ame = parsed.assistantMessageEvent;
	const type = str(parsed.type);
	const toolName = str(parsed.toolName);
	const toolCallId = str(parsed.toolCallId);
	const nested = parseNested(parsed, type, toolName, toolCallId);
	return {
		nested,
		type,
		toolCallId,
		toolName,
		args: isRecord(parsed.args) ? parsed.args : undefined,
		assistantMessageEvent: isRecord(ame) ? { type: str(ame.type), delta: ame.delta } : undefined,
		message: parseMessage(parsed.message),
	};
}
