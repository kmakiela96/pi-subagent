import * as fs from "node:fs";
import * as path from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { listToolConfigFiles } from "../tool-templates/registry.ts";
import { parseList, parseListStrict } from "../shared/frontmatter.ts";
import { errorMessage } from "../shared/errors.ts";
import { mainWorktreeRoot } from "../shared/paths.ts";

export type AgentScope = "user" | "project" | "both";
export type AgentSource = "user" | "project";

export type AgentDepth =
	| { readonly kind: "valid"; readonly value: number }
	| { readonly kind: "invalid"; readonly problem: string };

export interface AgentDefinition {

	name: string;
	description: string;
	model?: string;
	tools: string[];
	skills: string[];
	extensions: string[];

	readonly depth: AgentDepth;
	contextFiles: boolean;
	source: AgentSource;
	dir: string;
	agentFile: string;

	toolConfigs: string[];
	cliConfigs: string[];
}

export interface AgentDiagnostic {
	path: string;
	reason: string;
}

export interface AgentDiscoveryResult {
	agents: AgentDefinition[];
	diagnostics: AgentDiagnostic[];
	userAgentsDir: string;
	projectAgentsDir: string | null;
}

type AgentFrontmatter = {
	name?: unknown;
	description?: unknown;
	model?: unknown;
	tools?: unknown;
	skills?: unknown;
	extensions?: unknown;
	contextFiles?: unknown;
	depth?: unknown;
};

export { parseList };

export function readSystemPrompt(agent: AgentDefinition): string {
	const content = fs.readFileSync(agent.agentFile, "utf-8");
	return parseFrontmatter<AgentFrontmatter>(content).body;
}

export function localSkillDirs(agent: AgentDefinition): string[] {
	const skillsRoot = path.join(agent.dir, "skills");
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(skillsRoot, { withFileTypes: true });
	} catch {
		return [];
	}
	return entries
		.filter((e) => (e.isDirectory() || e.isSymbolicLink()) && !e.name.startsWith("."))
		.map((e) => path.join(skillsRoot, e.name))
		.filter((dir) => fs.existsSync(path.join(dir, "SKILL.md")));
}

function listToolConfigs(dir: string): { toolConfigs: string[]; cliConfigs: string[] } {
	let listing;
	try {
		listing = listToolConfigFiles(path.join(dir, "tools"));
	} catch {
		return { toolConfigs: [], cliConfigs: [] };
	}
	return {
		toolConfigs: listing.entries.map((e) => e.tool),
		cliConfigs: listing.cliEntries.map((e) => e.tool),
	};
}

function parseDepth(present: boolean, raw: unknown): AgentDepth {
	if (!present) return { kind: "valid", value: 0 };
	return typeof raw === "number" && Number.isInteger(raw) && raw >= 0
		? { kind: "valid", value: raw }
		: { kind: "invalid", problem: `invalid frontmatter field depth: must be a non-negative integer, got ${JSON.stringify(raw)}` };
}

function loadOne(dir: string, source: AgentSource, diagnostics: AgentDiagnostic[]): AgentDefinition | null {
	const name = path.basename(dir);
	const agentFile = path.join(dir, "AGENT.md");

	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch (e) {
		diagnostics.push({ path: dir, reason: `unreadable directory (${errorMessage(e)})` });
		return null;
	}

	if (!names.includes("AGENT.md")) {
		const wrongCase = names.find((n) => n.toLowerCase() === "agent.md");
		diagnostics.push({
			path: dir,
			reason: wrongCase ? `found "${wrongCase}" — the file must be named exactly AGENT.md` : "no AGENT.md",
		});
		return null;
	}

	let content: string;
	try {
		content = fs.readFileSync(agentFile, "utf-8");
	} catch (e) {
		diagnostics.push({ path: agentFile, reason: `unreadable (${errorMessage(e)})` });
		return null;
	}

	let frontmatter: AgentFrontmatter;
	try {
		frontmatter = parseFrontmatter<AgentFrontmatter>(content).frontmatter;
	} catch (e) {
		diagnostics.push({ path: agentFile, reason: `unparseable frontmatter (${errorMessage(e)})` });
		return null;
	}

	if (typeof frontmatter.description !== "string" || !frontmatter.description.trim()) {
		diagnostics.push({ path: agentFile, reason: "missing required frontmatter field: description" });
		return null;
	}

	if (frontmatter.name !== undefined && frontmatter.name !== null && typeof frontmatter.name !== "string") {
		diagnostics.push({
			path: agentFile,
			reason: `invalid frontmatter field name: must be a string, got ${typeof frontmatter.name} — agent skipped`,
		});
		return null;
	}

	if (typeof frontmatter.name === "string" && frontmatter.name !== name) {
		diagnostics.push({
			path: agentFile,
			reason: `frontmatter name "${frontmatter.name}" differs from directory name "${name}" — the directory name wins and the frontmatter name is ignored`,
		});
	}

	const lists: Record<"tools" | "skills" | "extensions", string[]> = { tools: [], skills: [], extensions: [] };
	for (const field of ["tools", "skills", "extensions"] as const) {
		const parsed = parseListStrict(frontmatter[field]);
		if (!parsed.ok) {
			diagnostics.push({
				path: agentFile,
				reason: `invalid frontmatter field ${field}: ${parsed.reason} — agent skipped`,
			});
			return null;
		}
		lists[field] = parsed.list;
	}

	const cf = frontmatter.contextFiles;
	if (cf !== undefined && cf !== null && typeof cf !== "boolean") {
		diagnostics.push({
			path: agentFile,
			reason: `invalid frontmatter field contextFiles: must be a boolean, got ${typeof cf} — agent skipped`,
		});
		return null;
	}

	const depth = parseDepth("depth" in frontmatter, frontmatter.depth);

	const declaredModel = typeof frontmatter.model === "string" && frontmatter.model.trim() ? frontmatter.model.trim() : undefined;
	if (declaredModel !== undefined && declaredModel.startsWith("-")) {
		diagnostics.push({
			path: agentFile,
			reason: `invalid model "${declaredModel}" (must not start with "-")`,
		});
		return null;
	}

	const { toolConfigs, cliConfigs } = listToolConfigs(dir);

	return {
		name,
		description: frontmatter.description.trim(),
		model: declaredModel,
		tools: lists.tools,
		skills: lists.skills,
		extensions: lists.extensions,
		depth,
		contextFiles: cf === true,
		source,
		dir,
		agentFile,
		toolConfigs,
		cliConfigs,
	};
}

function loadFromDir(dir: string, source: AgentSource, diagnostics: AgentDiagnostic[]): AgentDefinition[] {
	if (!fs.existsSync(dir)) return [];
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch (e) {
		diagnostics.push({ path: dir, reason: `unreadable agents directory (${errorMessage(e)})` });
		return [];
	}

	const agents: AgentDefinition[] = [];
	for (const entry of entries) {
		if (entry.name.startsWith(".")) continue;
		const full = path.join(dir, entry.name);
		let isDir = entry.isDirectory();
		if (!isDir && entry.isSymbolicLink()) {
			try {
				isDir = fs.statSync(full).isDirectory();
			} catch {
				isDir = false;
			}
		}
		if (!isDir) {
			if (entry.name.endsWith(".md")) {
				diagnostics.push({
					path: full,
					reason: "flat agent files are not discovered — an agent is a directory containing AGENT.md",
				});
			}
			continue;
		}
		const agent = loadOne(full, source, diagnostics);
		if (agent) agents.push(agent);
	}
	return agents;
}

function isDirectory(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

export function findNearestProjectAgentsDir(cwd: string): string | null {
	let current = cwd;
	while (true) {
		const candidate = path.join(current, CONFIG_DIR_NAME, "agents");
		if (isDirectory(candidate)) return candidate;
		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}
	const main = mainWorktreeRoot(cwd);
	if (main) {
		const candidate = path.join(main, CONFIG_DIR_NAME, "agents");
		if (isDirectory(candidate)) return candidate;
	}
	return null;
}

export function discoverAgents(cwd: string, scope: AgentScope, agentDir = getAgentDir()): AgentDiscoveryResult {
	const diagnostics: AgentDiagnostic[] = [];
	const userAgentsDir = path.join(agentDir, "agents");
	const projectAgentsDir = findNearestProjectAgentsDir(cwd);

	const userAgents = scope === "project" ? [] : loadFromDir(userAgentsDir, "user", diagnostics);
	const projectAgents =
		scope === "user" || !projectAgentsDir ? [] : loadFromDir(projectAgentsDir, "project", diagnostics);

	const byName = new Map<string, AgentDefinition>();
	for (const a of userAgents) byName.set(a.name, a);
	for (const a of projectAgents) byName.set(a.name, a);

	return {
		agents: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
		diagnostics,
		userAgentsDir,
		projectAgentsDir,
	};
}
