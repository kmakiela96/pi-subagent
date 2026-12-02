import * as path from "node:path";

export const SELF_EXTENSION_NAME = "subagent";

export const DISPATCHER_TOOL = "subagent";

export const HEARTBEAT_KIND = "heartbeat";

export function isPathSafeName(name: string): boolean {
	return name.length > 0 && !/[\\/\0]/.test(name) && !name.includes("..") && !path.isAbsolute(name);
}
