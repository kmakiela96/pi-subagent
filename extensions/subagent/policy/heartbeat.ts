export const HEARTBEAT_FRACTION = 4;
export const MIN_HEARTBEAT_MS = 500;
export const MAX_HEARTBEAT_MS = 15_000;
export const MIN_TOOL_IDLE_FOR_NESTING_MS = MIN_HEARTBEAT_MS * HEARTBEAT_FRACTION;

export function heartbeatIntervalMs(toolIdleMs: number): number | null {
	if (!Number.isFinite(toolIdleMs) || toolIdleMs < MIN_TOOL_IDLE_FOR_NESTING_MS) return null;
	return Math.min(MAX_HEARTBEAT_MS, Math.floor(toolIdleMs / HEARTBEAT_FRACTION));
}

export function canHeartbeat(toolIdleMs: number): boolean {
	return heartbeatIntervalMs(toolIdleMs) !== null;
}

export function mustRefuseForToolIdle(input: {
	readonly effectiveDepth: number;
	readonly holdsDispatcher: boolean;
	readonly toolIdleMs: number;
}): boolean {
	return input.effectiveDepth > 0 && input.holdsDispatcher && !canHeartbeat(input.toolIdleMs);
}

export function toolIdleTooSmallMessage(agentName: string, toolIdleMs: number): string {
	return (
		`agent "${agentName}": toolIdleMs is ${toolIdleMs}, below the ${MIN_TOOL_IDLE_FOR_NESTING_MS} ms minimum for an agent that dispatches ` +
		`(it must send a heartbeat every quarter of that limit to avoid being killed as idle while it waits). Raise toolIdleMs for this agent or set its depth to 0`
	);
}
