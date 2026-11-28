import * as path from "node:path";

export const SELF_EXTENSION_NAME = "subagent";

export function isPathSafeName(name: string): boolean {
	return name.length > 0 && !/[\\/\0]/.test(name) && !name.includes("..") && !path.isAbsolute(name);
}
