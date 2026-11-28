import type { TaskStatus, UsageStats } from "../shared/types.ts";
export type { TaskStatus, UsageStats };

export interface TruncationResult {
	text: string;
	truncated: boolean;
	omittedBytes: number;
}

const HEAD_SHARE = 0.3;

function isContinuation(b: number | undefined): boolean {
	return b !== undefined && (b & 0xc0) === 0x80;
}

function headBytes(buf: Buffer, maxBytes: number): string {
	let end = Math.max(0, Math.min(maxBytes, buf.byteLength));
	while (end > 0 && isContinuation(buf[end])) end--;
	return buf.subarray(0, end).toString("utf8");
}

function headSlice(text: string, maxBytes: number): string {
	const buf = Buffer.from(text, "utf8");
	if (buf.byteLength <= maxBytes) return text;
	const slice = headBytes(buf, maxBytes);
	const nl = slice.lastIndexOf("\n");
	return nl >= 0 ? slice.slice(0, nl) : slice;
}

function tailSlice(text: string, maxBytes: number): string {
	const buf = Buffer.from(text, "utf8");
	if (buf.byteLength <= maxBytes) return text;
	let start = buf.byteLength - maxBytes;
	while (start < buf.byteLength && isContinuation(buf[start])) start++;
	const slice = buf.subarray(start).toString("utf8");
	const nl = slice.indexOf("\n");
	return nl >= 0 ? slice.slice(nl + 1) : slice;
}

function marker(omitted: number, retained = false): string {
	if (retained) return `[output truncated — ${omitted} bytes omitted from the middle; retainedBytesPerTask cap reached, not kept in tool details either]`;
	return `[output truncated — ${omitted} bytes omitted from the middle; full result in tool details]`;
}

export function capText(text: string, capBytes: number, opts?: { trailingNotice?: boolean; retained?: boolean }): TruncationResult {
	const total = Buffer.byteLength(text, "utf8");
	if (total <= capBytes) return { text, truncated: false, omittedBytes: 0 };

	const wantTrailing = opts?.trailingNotice !== false;

	let omitted = total;
	let out = "";
	for (let pass = 0; pass < 6; pass++) {
		const join = `\n\n${marker(omitted, opts?.retained)}\n\n`;
		const notice = wantTrailing ? `\n\n${marker(omitted, opts?.retained)}` : "";
		const overhead = Buffer.byteLength(join, "utf8") + Buffer.byteLength(notice, "utf8");
		const contentBudget = capBytes - overhead;
		if (contentBudget <= 0) {

			out = headSlice(marker(total, opts?.retained), capBytes);
			if (Buffer.byteLength(out, "utf8") > capBytes) {
				out = headBytes(Buffer.from(out, "utf8"), capBytes);
			}
			break;
		}
		const headBudget = Math.floor(contentBudget * HEAD_SHARE);
		const tailBudget = contentBudget - headBudget;
		const head = headSlice(text, headBudget);
		const tail = tailSlice(text, tailBudget);
		out = `${head}${join}${tail}${notice}`;
		const next = Math.max(0, total - Buffer.byteLength(out, "utf8"));
		if (next === omitted) break;
		omitted = next;
	}

	return { text: out, truncated: true, omittedBytes: Math.max(0, total - Buffer.byteLength(out, "utf8")) };
}

export function emptyUsage(): UsageStats {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };
}

export function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}

export function formatUsage(usage: UsageStats, model?: string): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens > 0) parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	if (model) parts.push(model);
	return parts.join(" ");
}

export function formatDuration(ms: number): string {
	if (ms < 1000) return `${ms}ms`;
	const s = ms / 1000;
	if (s < 60) return `${s.toFixed(1)}s`;
	const m = Math.floor(s / 60);
	return `${m}m${Math.round(s - m * 60)}s`;
}

export interface TaskSectionInput {
	index: number;
	total: number;
	agent: string;
	status: TaskStatus;
	elapsedMs: number;
	truncated: boolean;
	usage: UsageStats;
	model?: string;
	body: string;
}

export function formatTaskSection(t: TaskSectionInput): string {
	const header =
		`### task ${t.index + 1}/${t.total} | agent: ${t.agent} | status: ${t.status} | ` +
		`elapsed: ${formatDuration(t.elapsedMs)} | truncated: ${t.truncated ? "yes" : "no"} | ` +
		`usage: ${formatUsage(t.usage, t.model) || "none"}`;
	const note =
		t.status === "load-failure"
			? "load-failure: the child aborted before its first message; its configured tool restrictions were never in force.\n\n"
			: "";
	return `${header}\n\n${note}${t.body || "(no output)"}`;
}
