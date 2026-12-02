import * as fs from "node:fs";
import * as path from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type, type TUnsafe } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import type { LoadedConfig } from "../shared/config.ts";
import { containmentRoot, isWithin, mainWorktreeRoot } from "../shared/paths.ts";
import { findNearestProjectAgentsDir } from "../agents/discovery.ts";
import { scaffoldAgent, type ScaffoldContext, type ScaffoldInput, type ScaffoldResult } from "./scaffold.ts";

export const SCAFFOLD_REFRESH_NOTE =
	"Nothing else was refreshed: quarantine checks and the subagent tool description are rebuilt on the next session start.";

export const SCAFFOLD_USAGE =
	'usage: /scaffold-agent [name] [--scope user|project] [--description "text"] [--model id] [--tools a,b] [--skills a,b] [--extensions a,b] [--depth n (0 or absent: cannot dispatch; 1: may dispatch, needs the subagent tool and no shell-like tool)] [--block-write \'glob1,glob2\' (comma-separated, no escaping)] [--prompt "text"] [--cli-json \'{"<tool>": {"binary": "/abs/path", "subcommands": {...}}}\' (inline JSON carrying the whole templateConfigs object, as the scaffold_agent tool does: template overrides such as write and CLI configs, all keyed by tool name; each non-template key must also be in --tools)] [--force]';

export const ScaffoldParams = Type.Object({
	name: Type.String({ description: "Agent directory name: lowercase letters, digits, '-' and '_'" }),
	scope: StringEnum(["user", "project"] as const, {
		description: "user: the user agents directory. project: <project root>/.pi/agents (always requires user approval)",
	}) as unknown as TUnsafe<"user" | "project">,
	description: Type.String({ description: "One-line description of what the agent is for" }),
	model: Type.Optional(Type.String({ description: "Model id the agent should use" })),
	tools: Type.Optional(Type.Array(Type.String(), { description: "Tool allowlist, e.g. read, ls, grep, find, write" })),
	extensions: Type.Optional(Type.Array(Type.String(), { description: "Extension names the agent may load" })),
	skills: Type.Optional(Type.Array(Type.String(), { description: "Skill names for the agent" })),
	depth: Type.Optional(Type.Integer({ minimum: 0, description: "Nesting depth. 0 or absent: the agent cannot dispatch. 1: it may dispatch (requires the subagent tool and no shell-like tool)" })),
	templateConfigs: Type.Optional(
		Type.Record(Type.String(), Type.Any(), {
			description:
				'Per-tool template configuration as a map from tool name to its config object, e.g. {"write": {"blockedPaths": ["src/**"]}}. Each key must also be listed in tools.',
		}),
	),
	systemPrompt: Type.Optional(Type.String({ description: "System prompt body for the agent" })),
	force: Type.Optional(Type.Boolean({ description: "Overwrite an existing agent. Without it an existing agent makes the call fail." })),
}, { additionalProperties: false });

export interface HostScaffoldEnv {
	cwd: string;
	hasUI: boolean;
	isProjectTrusted: () => boolean;
	ui: { confirm: (title: string, message: string) => Promise<boolean> };
	knownExtensionTools?: Readonly<Record<string, readonly string[]>>;
	config?: Pick<LoadedConfig, "forAgent" | "base">;
}

export function buildScaffoldContext(env: HostScaffoldEnv, agentDir = getAgentDir()): ScaffoldContext {
	const root = containmentRoot(env.cwd);
	const nearest = findNearestProjectAgentsDir(env.cwd);
	const main = mainWorktreeRoot(env.cwd);
	const fromMain = !!(main && nearest && isWithin(main, nearest) && !isWithin(root, nearest));
	return {
		userAgentsDir: path.join(agentDir, "agents"),
		projectAgentsDir: nearest && !fromMain ? nearest : path.join(root, CONFIG_DIR_NAME, "agents"),
		projectRoot: root,
		knownExtensionTools: env.knownExtensionTools,
		config: env.config,
	};
}

export async function authorizeProjectScope(
	env: HostScaffoldEnv,
	ctx: ScaffoldContext,
	name: string,
	caller: "tool" | "command" = "command",
): Promise<string | null> {
	if (caller === "command" && env.isProjectTrusted()) return null;
	if (!env.hasUI) {
		return caller === "tool"
			? `project scope refused: model-initiated project agents always need user approval and this run cannot prompt. Use scope "user".`
			: `project scope refused: the project is not trusted and this run cannot prompt. Use scope "user" or trust the project first.`;
	}
	const ok = await env.ui.confirm(
		"Create a project-local agent?",
		`Agent: ${name}\nTarget: ${ctx.projectAgentsDir}\n\nThis target is repo-controlled: files there are committed and shared with the repository, and should be gitignored unless you intend that. ${caller === "tool" ? "The model requested this. " : ""}Only continue if you trust it.`,
	);
	return ok ? null : "project scope refused: not approved.";
}

export function agentExists(ctx: ScaffoldContext, scope: "user" | "project", name: string): boolean {
	try {
		fs.lstatSync(path.join(scope === "user" ? ctx.userAgentsDir : ctx.projectAgentsDir, name));
		return true;
	} catch {
		return false;
	}
}

export function formatScaffoldResult(result: ScaffoldResult): string {
	if (result.ok) {
		const lines = ["scaffold_agent: created", ...result.paths.map((p) => `- ${p}`)];
		if (result.warnings.length > 0) lines.push("warnings:", ...result.warnings.map((w) => `- ${w}`));
		lines.push(SCAFFOLD_REFRESH_NOTE);
		return lines.join("\n");
	}
	return ["scaffold_agent: refused, nothing was written", ...result.errors.map((e) => `- ${e}`)].join("\n");
}

export function normalizeToolInput(params: Partial<ScaffoldInput>): ScaffoldInput {
	return {
		name: params.name as string,
		scope: params.scope as "user" | "project",
		description: params.description as string,
		model: params.model,
		tools: params.tools ?? [],
		extensions: params.extensions ?? [],
		skills: params.skills ?? [],
		depth: params.depth,
		templateConfigs: params.templateConfigs ?? {},
		systemPrompt: params.systemPrompt,
		force: params.force,
	};
}

export async function runScaffoldTool(params: Partial<ScaffoldInput>, env: HostScaffoldEnv): Promise<{ text: string; isError: boolean }> {
	const input = normalizeToolInput(params);
	const ctx = buildScaffoldContext(env);
	if (input.scope === "project") {
		const refusal = await authorizeProjectScope(env, ctx, String(input.name), "tool");
		if (refusal) return { text: `scaffold_agent: ${refusal}`, isError: true };
	}
	if (input.force === true && env.hasUI && typeof input.name === "string" && agentExists(ctx, input.scope, input.name)) {
		const ok = await env.ui.confirm(
			"Replace existing agent?",
			`The model asked to overwrite agent "${input.name}" in ${input.scope} scope, replacing its AGENT.md and tool restrictions. Overwrite it?`,
		);
		if (!ok) return { text: `scaffold_agent: overwrite of "${input.name}" not approved; nothing was written`, isError: true };
	}
	const result = await scaffoldAgent(input, ctx);
	return { text: formatScaffoldResult(result), isError: !result.ok };
}

export interface Token {
	text: string;
	quoted: boolean;
}

export function tokenize(input: string): { ok: true; tokens: Token[] } | { ok: false; error: string } {
	const tokens: Token[] = [];
	let cur = "";
	let has = false;
	let quoted = false;
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < input.length; i++) {
		const c = input[i];
		if (quote === "'") {
			if (c === "'") quote = null;
			else cur += c;
		} else if (quote === '"') {
			if (c === '"') quote = null;
			else if (c === "\\" && i + 1 < input.length && (input[i + 1] === '"' || input[i + 1] === "\\")) cur += input[++i];
			else cur += c;
		} else if (c === "'" || c === '"') {
			if (!has) quoted = true;
			quote = c;
			has = true;
		} else if (c === "\\") {
			if (i + 1 >= input.length) return { ok: false, error: "dangling backslash at end of arguments" };
			cur += input[++i];
			has = true;
		} else if (/\s/.test(c)) {
			if (has) tokens.push({ text: cur, quoted });
			cur = "";
			has = false;
			quoted = false;
		} else {
			cur += c;
			has = true;
		}
	}
	if (quote) return { ok: false, error: `unterminated ${quote} quote` };
	if (has) tokens.push({ text: cur, quoted });
	return { ok: true, tokens };
}

export interface ParsedScaffoldArgs {
	name?: string;
	scope: "user" | "project";
	description?: string;
	model?: string;
	tools: string[];
	extensions: string[];
	skills: string[];
	depth?: number;
	blockWrite?: string[];
	cliJson?: Record<string, unknown>;
	systemPrompt?: string;
	force: boolean;
}

const VALUE_FLAGS = new Set(["scope", "description", "model", "tools", "skills", "extensions", "depth", "block-write", "prompt", "cli-json"]);

const splitList = (v: string): string[] =>
	v
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);

export function parseScaffoldArgs(input: string): { ok: true; args: ParsedScaffoldArgs } | { ok: false; error: string } {
	const tok = tokenize(input);
	if (!tok.ok) return { ok: false, error: `${tok.error}. ${SCAFFOLD_USAGE}` };
	const args: ParsedScaffoldArgs = { scope: "user", tools: [], extensions: [], skills: [], force: false };
	const t = tok.tokens;
	const seen = new Set<string>();
	for (let i = 0; i < t.length; i++) {
		const { text, quoted } = t[i];
		if (quoted || !text.startsWith("--")) {
			if (args.name !== undefined) return { ok: false, error: `unexpected extra argument ${JSON.stringify(text)}. ${SCAFFOLD_USAGE}` };
			args.name = text;
			continue;
		}
		const eq = text.indexOf("=");
		const flag = eq === -1 ? text.slice(2) : text.slice(2, eq);
		if (flag === "force") {
			if (eq !== -1) return { ok: false, error: `--force takes no value. ${SCAFFOLD_USAGE}` };
			if (seen.has("force")) return { ok: false, error: `duplicate flag --force. ${SCAFFOLD_USAGE}` };
			seen.add("force");
			args.force = true;
			continue;
		}
		if (!VALUE_FLAGS.has(flag)) return { ok: false, error: `unknown flag --${flag}. ${SCAFFOLD_USAGE}` };
		if (seen.has(flag)) return { ok: false, error: `duplicate flag --${flag}. ${SCAFFOLD_USAGE}` };
		seen.add(flag);
		let value: string;
		if (eq !== -1) value = text.slice(eq + 1);
		else {
			const next = t[i + 1];
			if (!next || (!next.quoted && next.text.startsWith("--"))) return { ok: false, error: `flag --${flag} requires a value. ${SCAFFOLD_USAGE}` };
			value = next.text;
			i++;
		}
		switch (flag) {
			case "scope":
				if (value !== "user" && value !== "project") return { ok: false, error: `--scope must be "user" or "project", got ${JSON.stringify(value)}` };
				args.scope = value;
				break;
			case "description":
				args.description = value;
				break;
			case "model":
				args.model = value;
				break;
			case "prompt":
				args.systemPrompt = value;
				break;
			case "tools":
				args.tools = splitList(value);
				break;
			case "skills":
				args.skills = splitList(value);
				break;
			case "extensions":
				args.extensions = splitList(value);
				break;
			case "depth": {
				if (!/^\d+$/.test(value)) return { ok: false, error: `--depth must be a non-negative integer, got ${JSON.stringify(value)}. ${SCAFFOLD_USAGE}` };
				args.depth = Number(value);
				break;
			}
			case "block-write": {
				const globs = splitList(value);
				if (globs.length === 0) {
					return { ok: false, error: `--block-write requires at least one non-empty glob (got ${JSON.stringify(value)}). ${SCAFFOLD_USAGE}` };
				}
				args.blockWrite = globs;
				break;
			}
			case "cli-json": {
				let parsedJson: unknown;
				try {
					parsedJson = JSON.parse(value);
				} catch (e) {
					return { ok: false, error: `--cli-json is not valid JSON (${e instanceof Error ? e.message : String(e)}). ${SCAFFOLD_USAGE}` };
				}
				if (typeof parsedJson !== "object" || parsedJson === null || Array.isArray(parsedJson)) {
					return { ok: false, error: `--cli-json must be a JSON object mapping tool name to config. ${SCAFFOLD_USAGE}` };
				}
				args.cliJson = parsedJson as Record<string, unknown>;
				break;
			}
		}
	}
	return { ok: true, args };
}

export function argsToInput(args: ParsedScaffoldArgs, name: string, description: string, force: boolean): ScaffoldInput {
	const templateConfigs: Record<string, unknown> = { ...(args.cliJson ?? {}) };
	if (args.blockWrite) templateConfigs.write = { blockedPaths: args.blockWrite };
	return {
		name,
		scope: args.scope,
		description,
		model: args.model,
		tools: args.tools,
		extensions: args.extensions,
		skills: args.skills,
		depth: args.depth,
		templateConfigs,
		systemPrompt: args.systemPrompt,
		force: force || undefined,
	};
}

export interface CommandUi {
	input: (title: string, placeholder?: string) => Promise<string | undefined>;
	confirm: (title: string, message: string) => Promise<boolean>;
	notify: (message: string, level?: "info" | "warning" | "error") => void;
}

export async function runScaffoldCommand(argString: string, env: HostScaffoldEnv & { ui: CommandUi }): Promise<{ text: string; isError: boolean }> {
	const fail = (text: string) => ({ text: `scaffold-agent: ${text}`, isError: true });
	const parsed = parseScaffoldArgs(argString ?? "");
	if (!parsed.ok) return fail(parsed.error);
	const args = parsed.args;
	if (args.blockWrite && args.cliJson && Object.prototype.hasOwnProperty.call(args.cliJson, "write")) {
		return fail(`--block-write and a "write" key in --cli-json both configure write; use only one. ${SCAFFOLD_USAGE}`);
	}
	let name = args.name;
	let description = args.description;
	if (name === undefined || description === undefined) {
		if (!env.hasUI) {
			const missing = [name === undefined ? "name" : null, description === undefined ? "--description" : null].filter(Boolean).join(" and ");
			return fail(`missing ${missing} and no UI is available to ask. ${SCAFFOLD_USAGE}`);
		}
		if (name === undefined) name = (await env.ui.input("Agent name", "e.g. qa"))?.trim();
		if (!name) return fail("canceled: no agent name given");
		if (description === undefined) description = (await env.ui.input("Agent description", "What is this agent for?"))?.trim();
		if (!description) return fail("canceled: no description given");
	}
	const ctx = buildScaffoldContext(env);
	if (args.scope === "project") {
		const refusal = await authorizeProjectScope(env, ctx, name);
		if (refusal) return fail(refusal);
	}
	let force = args.force;
	if (!force && agentExists(ctx, args.scope, name)) {
		if (!env.hasUI) return fail(`agent "${name}" already exists; pass --force to replace it`);
		const ok = await env.ui.confirm("Replace existing agent?", `Agent "${name}" already exists in ${args.scope} scope. Overwrite it?`);
		if (!ok) return fail(`canceled: agent "${name}" left unchanged`);
		force = true;
	}
	const result = await scaffoldAgent(argsToInput(args, name, description, force), ctx);
	return { text: formatScaffoldResult(result).replace(/^scaffold_agent:/, "scaffold-agent:"), isError: !result.ok };
}
