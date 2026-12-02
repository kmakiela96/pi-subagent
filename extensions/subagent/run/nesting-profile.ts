import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentDefinition } from "../agents/discovery.ts";
import { errorMessage, isErrnoException } from "../shared/errors.ts";
import type { RestrictionProfile } from "../shared/nesting.ts";
import { type ToolConfigEntry, type ToolConfigListing, listToolConfigFiles } from "../tool-templates/registry.ts";

function readJsonFile(file: string): unknown {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf-8");
	} catch (e) {
		throw new Error(`${file}: unreadable (${errorMessage(e)})`);
	}
	try {
		return JSON.parse(text);
	} catch {
		throw new Error(`${file}: not valid JSON`);
	}
}

function listing(toolsDir: string): ToolConfigListing | undefined {
	try {
		return listToolConfigFiles(toolsDir);
	} catch (e) {
		if (isErrnoException(e) && e.code === "ENOENT") return undefined;
		throw e;
	}
}

function blockedPathsOf(entry: ToolConfigEntry): readonly string[] | undefined {
	const data = readJsonFile(entry.path);
	if (typeof data !== "object" || data === null || Array.isArray(data)) throw new Error(`${entry.path}: tool configuration must be a JSON object`);
	if (!("blockedPaths" in data)) return undefined;
	const blocked = data.blockedPaths;
	if (!Array.isArray(blocked) || !blocked.every((b): b is string => typeof b === "string")) {
		throw new Error(`${entry.path}: blockedPaths must be an array of strings`);
	}
	return blocked;
}

export function snapshotProfile(agent: AgentDefinition, model: string | null): RestrictionProfile {
	const files = listing(path.join(agent.dir, "tools"));
	const held = (entry: ToolConfigEntry): boolean => agent.tools.includes(entry.tool);
	return {
		tools: [...agent.tools],
		blockedSets: Object.fromEntries(
			(files?.entries ?? []).filter(held).flatMap((entry) => {
				const blocked = blockedPathsOf(entry);
				return blocked === undefined ? [] : [[entry.tool, [...blocked]] as const];
			}),
		),
		cliConfigs: Object.fromEntries((files?.cliEntries ?? []).filter(held).map((entry) => [entry.tool, readJsonFile(entry.path)] as const)),
		skills: [...agent.skills],
		extensions: [...agent.extensions],
		model,
	};
}
