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
	type?: string;
	toolCallId?: string;
	toolName?: string;
	args?: Record<string, unknown>;
	assistantMessageEvent?: { type?: string; delta?: unknown };
	message?: ChildMessage;
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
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
	return {
		type: str(parsed.type),
		toolCallId: str(parsed.toolCallId),
		toolName: str(parsed.toolName),
		args: isRecord(parsed.args) ? parsed.args : undefined,
		assistantMessageEvent: isRecord(ame) ? { type: str(ame.type), delta: ame.delta } : undefined,
		message: parseMessage(parsed.message),
	};
}
