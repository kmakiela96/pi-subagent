import { heartbeatIntervalMs } from "../policy/heartbeat.ts";
import { HEARTBEAT_KIND } from "../shared/names.ts";
import { sumUsage, type UsageStats } from "../shared/types.ts";

export const HEARTBEAT_VERSION = 1;

export interface HeartbeatDetails {
	readonly kind: typeof HEARTBEAT_KIND;
	readonly version: typeof HEARTBEAT_VERSION;
	readonly usage: HeartbeatUsage;
}

export type HeartbeatUsage = Readonly<UsageStats>;

export const HEARTBEAT_TEXT = "heartbeat";

export function heartbeatUsage(items: readonly UsageStats[]): HeartbeatUsage {
	return sumUsage(items);
}

export function heartbeatDetails(items: readonly UsageStats[] = []): HeartbeatDetails {
	return { kind: HEARTBEAT_KIND, version: HEARTBEAT_VERSION, usage: heartbeatUsage(items) };
}

export interface HeartbeatUpdate {
	readonly content: [{ type: "text"; text: string }];
	readonly details: HeartbeatDetails;
}

export function startDispatchHeartbeat(input: {
	readonly nested: { readonly toolIdleMs: number } | undefined;
	readonly onUpdate: ((update: HeartbeatUpdate) => void) | undefined;
	readonly signal: AbortSignal;
	readonly usage?: () => readonly UsageStats[];
	readonly timers?: HeartbeatTimers<number>;
}): () => void {
	const { nested, onUpdate } = input;
	if (!nested || !onUpdate) return () => undefined;
	const base = {
		toolIdleMs: nested.toolIdleMs,
		signal: input.signal,
		send: () => onUpdate({ content: [{ type: "text", text: HEARTBEAT_TEXT }], details: heartbeatDetails(input.usage?.() ?? []) }),
	};
	return input.timers ? startHeartbeat({ ...base, timers: input.timers }) : startHeartbeat(base);
}

export interface HeartbeatTimers<H = NodeJS.Timeout> {
	readonly setInterval: (fn: () => void, ms: number) => H;
	readonly clearInterval: (handle: H) => void;
}

const realTimers: HeartbeatTimers<NodeJS.Timeout> = {
	setInterval: (fn, ms) => {
		const t = setInterval(fn, ms);
		t.unref?.();
		return t;
	},
	clearInterval: (h) => clearInterval(h),
};

interface HeartbeatInput {
	readonly toolIdleMs: number;
	readonly signal: AbortSignal;
	readonly send: () => void;
}

export function startHeartbeat(input: HeartbeatInput & { readonly timers?: undefined }): () => void;
export function startHeartbeat<H>(input: HeartbeatInput & { readonly timers: HeartbeatTimers<H> }): () => void;
export function startHeartbeat(input: HeartbeatInput & { readonly timers?: HeartbeatTimers<NodeJS.Timeout> }): () => void {
	return runHeartbeat(input, input.timers ?? realTimers);
}

function runHeartbeat<H>(input: HeartbeatInput, timers: HeartbeatTimers<H>): () => void {
	const interval = heartbeatIntervalMs(input.toolIdleMs);
	if (interval === null) return () => undefined;
	let handle: H | null = null;
	const stop = (): void => {
		if (handle !== null) timers.clearInterval(handle);
		handle = null;
		input.signal.removeEventListener("abort", stop);
	};
	if (input.signal.aborted) return stop;
	input.signal.addEventListener("abort", stop, { once: true });
	handle = timers.setInterval(() => {
		if (input.signal.aborted) stop();
		else {
			try {
				input.send();
			} catch {
				stop();
			}
		}
	}, interval);
	return stop;
}
