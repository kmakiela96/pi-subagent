import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { AgentDefinition } from "./agents/discovery.ts";
import { containmentRoot, realpath } from "./shared/paths.ts";
import type { DisplayItem, TaskRequest, TaskResult } from "./shared/types.ts";
import { type ResourceResolution, resolveResources as resolveResourcesWith } from "./run/resources.ts";
import { type RunOptions, runTask as runTaskWith } from "./run/spawn.ts";

export {
	buildExtensionArgs,
	childEnv,
	type InvocationResolution,
	looksLikePi,
	PI_BIN_ENV,
	type PiInvocation,
	resolvePiInvocation,
	wrapTask,
} from "./run/invocation.ts";
export { type CwdResolution, type ResourceResolution, resolveCwd, SELF_EXTENSION_NAME } from "./run/resources.ts";
export { newRunningResult, type RunOptions } from "./run/spawn.ts";
export { mapWithConcurrency } from "./run/concurrency.ts";
export { containmentRoot, getAgentDir };
export type { DisplayItem, TaskRequest, TaskResult };

const SELF_DIR_REAL = realpath(path.dirname(fileURLToPath(import.meta.url)));
const SELF_ENTRY_REAL = path.join(SELF_DIR_REAL, "index.ts");
const SELF_ENTRY_ID = fileId(SELF_ENTRY_REAL);

function fileId(p: string): string | null {
	try {
		const st = fs.statSync(p);
		return `${st.dev}:${st.ino}`;
	} catch {
		return null;
	}
}

function packageEntries(dir: string): string[] {
	try {
		const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
		const list: unknown = pkg?.pi?.extensions;
		return Array.isArray(list) ? list.filter((e): e is string => typeof e === "string").map((e) => path.resolve(dir, e)) : [];
	} catch {
		return [];
	}
}

export function resolvesToSelf(p: string): boolean {
	const real = realpath(p);
	if (real === SELF_DIR_REAL || real === SELF_ENTRY_REAL) return true;
	if (real.startsWith(SELF_DIR_REAL + path.sep)) return true;
	let isDir = false;
	try {
		isDir = fs.statSync(real).isDirectory();
	} catch {
		return false;
	}
	if (isDir) {
		if (resolvesToSelfFile(path.join(real, "index.ts"))) return true;
		return packageEntries(real).some((e) => resolvesToSelf(e));
	}
	return resolvesToSelfFile(real);
}

function resolvesToSelfFile(p: string): boolean {
	const id = fileId(p);
	return id !== null && id === SELF_ENTRY_ID;
}

export const RUNTIME_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "subagent-runtime.ts");
export const DISPATCHER_ENTRY_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "index.ts");
export const PARENT_GUARD_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "parent-guard.ts");

export async function resolveResources(
	agent: AgentDefinition,
	cwd: string,
	agentDir: string,
	opts?: { viaAllowlist?: boolean },
): Promise<ResourceResolution> {
	return resolveResourcesWith(agent, cwd, agentDir, resolvesToSelf, opts);
}

export async function runTaskWithSelf(opts: RunOptions): Promise<TaskResult> {
	return runTaskWith(opts, { resolvesToSelf, runtimePath: RUNTIME_PATH, guardPath: PARENT_GUARD_PATH, dispatcherPath: DISPATCHER_ENTRY_PATH });
}

export const runTask = runTaskWithSelf;
