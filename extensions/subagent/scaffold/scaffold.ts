import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { advisoryFlagNames, validateCliConfig, type CliConfig } from "../cli/config.ts";
import { DEFAULT_CONFIG, type LoadedConfig } from "../shared/config.ts";
import { checkConflicts, type TemplateToolInfo } from "../policy/conflict-rule.ts";
import { checkDepthRules, renderDepthViolation } from "../policy/depth.ts";
import { checkCrossList } from "../policy/cross-list.ts";
import { errorMessage } from "../shared/errors.ts";
import { isPathSafeName, SELF_EXTENSION_NAME } from "../shared/names.ts";
import { closest, knownPropertyNames } from "../shared/suggest.ts";
import {
	CLI_SUFFIX,
	CLI_TEMPLATE_NAME,
	CONFIG_SUFFIX,
	DEFAULT_TEMPLATES_DIR,
	isSafeToolName,
	listTemplateNames,
	loadTemplateAndValidateConfigObject,
	NoTemplateError,
	TOOL_NAME_PATTERN,
	assertTemplateContract,
	resolveTemplatePath,
	restrictedToolInfo,
	type TemplateResolver,
} from "../tool-templates/registry.ts";

async function misspelledTemplate(tool: string, data: unknown, templateNames: string[], resolver: TemplateResolver | undefined): Promise<string | undefined> {
	const near = closest(tool, templateNames);
	if (near !== undefined) return near;
	if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
	const keys = Object.keys(data);
	if (keys.includes("binary") || keys.includes("subcommands")) return undefined;
	for (const name of templateNames) {
		try {
			const templatePath = resolver ? resolver.resolveTemplatePath(name) : resolveTemplatePath(name);
			const template = assertTemplateContract(await import(pathToFileURL(templatePath).href));
			const own = knownPropertyNames(template.configSchema as unknown as Record<string, unknown>);
			if (keys.some((k) => own.includes(k))) return name;
		} catch {
			continue;
		}
	}
	return undefined;
}

export interface ScaffoldInput {
	name: string;
	scope: "user" | "project";
	description: string;
	model?: string;
	tools: string[];
	extensions: string[];
	skills: string[];
	depth?: number;
	templateConfigs: Record<string, unknown>;
	systemPrompt?: string;
	force?: boolean;
}

export interface ScaffoldContext {
	userAgentsDir: string;
	projectAgentsDir: string;
	projectRoot?: string;
	config?: Pick<LoadedConfig, "forAgent" | "base">;
	resolver?: TemplateResolver;
	knownExtensionTools?: Readonly<Record<string, readonly string[]>>;
}

export type ScaffoldResult = { ok: true; paths: string[]; warnings: string[] } | { ok: false; errors: string[] };

export const AGENT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface PlannedAgent {
	name: string;
	agentsDir: string;
	files: { relPath: string; content: string }[];
	warnings: string[];
}

function checkList(field: string, value: unknown, errors: string[]): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
		errors.push(`${field} must be an array of strings`);
		return [];
	}
	const out: string[] = [];
	for (const v of value as string[]) {
		const t = v.trim();
		if (t === "" || /[,\r\n]/.test(t)) {
			errors.push(`${field} entry ${JSON.stringify(v)} must be non-empty and contain no commas or newlines`);
			continue;
		}
		out.push(t);
	}
	return out;
}

export function renderAgentMd(plan: {
	description: string;
	model?: string;
	tools: string[];
	skills: string[];
	extensions: string[];
	depth?: number;
	systemPrompt?: string;
}): string {
	const lines = ["---", `description: ${JSON.stringify(plan.description)}`];
	if (plan.model) lines.push(`model: ${JSON.stringify(plan.model)}`);
	lines.push(`tools: ${JSON.stringify(plan.tools)}`);
	lines.push(`skills: ${JSON.stringify(plan.skills)}`);
	lines.push(`extensions: ${JSON.stringify(plan.extensions)}`);
	if (plan.depth) lines.push(`depth: ${plan.depth}`);
	lines.push("---", "");
	return lines.join("\n") + (plan.systemPrompt ?? "");
}

export async function planScaffold(req: ScaffoldInput, ctx: ScaffoldContext): Promise<{ ok: true; plan: PlannedAgent } | { ok: false; errors: string[] }> {
	const errors: string[] = [];
	const name = req?.name;
	if (typeof name !== "string" || !AGENT_NAME_PATTERN.test(name)) {
		errors.push(`invalid agent name ${JSON.stringify(name)}: must match ${AGENT_NAME_PATTERN} (lowercase letters, digits, "-" and "_"; no path separators)`);
	}
	if (req?.scope !== "user" && req?.scope !== "project") errors.push(`invalid scope ${JSON.stringify(req?.scope)}: must be "user" or "project"`);
	if (typeof req?.description !== "string" || req.description.trim() === "") errors.push("description is required and must be non-empty");
	if (req?.model !== undefined && (typeof req.model !== "string" || req.model.trim() === "")) errors.push("model must be a non-empty string when given");
	if (req?.systemPrompt !== undefined && typeof req.systemPrompt !== "string") errors.push("systemPrompt must be a string when given");
	const tools = checkList("tools", req?.tools, errors);
	for (const t of tools) {
		if (!isSafeToolName(t)) errors.push(`tools entry ${JSON.stringify(t)} is not a valid tool name (must match ${TOOL_NAME_PATTERN})`);
	}
	const extensions = checkList("extensions", req?.extensions, errors);
	for (const e of extensions) {
		if (e.toLowerCase() === SELF_EXTENSION_NAME) {
			errors.push(`extensions entry ${JSON.stringify(e)} is the dispatcher itself; recursive dispatch is not allowed`);
		} else if (!isPathSafeName(e)) {
			errors.push(`extensions entry ${JSON.stringify(e)} is not a plain name (path separators and ".." are not allowed)`);
		}
	}
	const skills = checkList("skills", req?.skills, errors);
	for (const s of skills) {
		if (!isPathSafeName(s)) {
			errors.push(`skills entry ${JSON.stringify(s)} is not a plain name (path separators and ".." are not allowed)`);
		}
	}
	if (req?.depth !== undefined && (typeof req.depth !== "number" || !Number.isInteger(req.depth) || req.depth < 0)) {
		errors.push(`depth must be a non-negative integer when given, got ${JSON.stringify(req.depth)}`);
	}
	const configs = req?.templateConfigs ?? {};
	if (typeof configs !== "object" || configs === null || Array.isArray(configs)) {
		errors.push("templateConfigs must be an object mapping tool name to config object");
	}
	if (errors.length > 0) return { ok: false, errors };

	const toolSet = new Set(tools);
	const templateTools: Record<string, TemplateToolInfo> = {};
	const configFiles: { tool: string; config: unknown }[] = [];
	const cliFiles: { tool: string; config: CliConfig }[] = [];
	const cliWarnings: string[] = [];
	const templateNames = listTemplateNames(ctx.resolver?.dir ?? DEFAULT_TEMPLATES_DIR);
	const toolIdleMs = (ctx.config?.forAgent(name) ?? DEFAULT_CONFIG).timeouts.toolIdleMs;
	for (const [tool, data] of Object.entries(configs)) {
		if (!isSafeToolName(tool)) {
			errors.push(`templateConfigs key ${JSON.stringify(tool)} is not a valid tool name`);
			continue;
		}
		if (!toolSet.has(tool)) {
			errors.push(`templateConfigs has a config for "${tool}" which is absent from tools (${tools.join(", ") || "empty"}). Ways forward: add "${tool}" to tools, or drop its config.`);
			continue;
		}
		if (tool !== CLI_TEMPLATE_NAME && !templateNames.includes(tool)) {
			const meant = await misspelledTemplate(tool, data, templateNames, ctx.resolver);
			if (meant !== undefined) {
				errors.push(`templateConfigs key "${tool}" is not a template and not a CLI config: did you mean template "${meant}"?`);
				continue;
			}
			const checked = validateCliConfig(`tools/${tool}${CLI_SUFFIX}`, data, {
				agentTools: tools,
				templateNames,
				knownExtensionTools: ctx.knownExtensionTools,
				toolIdleMs,
				checkBinary: true,
			});
			if (checked.errors.length > 0 || checked.config === undefined) {
				errors.push(...checked.errors);
				continue;
			}
			cliFiles.push({ tool, config: checked.config });
			cliWarnings.push(...advisoryFlagNames(tool, checked.config));
			continue;
		}
		try {
			const { config, template } = await loadTemplateAndValidateConfigObject(tool, data, ctx.resolver);
			templateTools[tool] = restrictedToolInfo(template);
			configFiles.push({ tool, config });
		} catch (e) {
			if (e instanceof NoTemplateError) {
				errors.push(`templateConfigs key "${tool}" has no matching template: ${e.message}`);
			} else {
				errors.push(`tool "${tool}": ${errorMessage(e)}`);
			}
		}
	}
	if (errors.length > 0) return { ok: false, errors };

	const result = checkConflicts({
		tools,
		templateTools,
		cliTools: cliFiles.map((f) => f.tool),
		knownExtensionTools: ctx.knownExtensionTools,
	});
	for (const c of result.conflicts) errors.push(c.message);
	errors.push(
		...checkDepthRules({
			depth: req.depth ?? 0,
			tools,
			maxDepth: (ctx.config?.base ?? DEFAULT_CONFIG).maxDepth,
			exemptTools: [...configFiles.map((f) => f.tool), ...cliFiles.map((f) => f.tool)],
			knownExtensionTools: ctx.knownExtensionTools,
		}).map(renderDepthViolation),
	);
	const cross = checkCrossList({
		tools,
		extensions,
		templateTools: configFiles.map((f) => f.tool),
		cliTools: cliFiles.map((f) => f.tool),
		knownExtensionTools: ctx.knownExtensionTools,
	});
	errors.push(...cross.errors);
	if (errors.length > 0) return { ok: false, errors };

	const crossTools = new Set(cross.diagnostics.map((d) => d.tool));
	const cliNames = new Set(cliFiles.map((f) => f.tool));
	const warnings = [
		...skills.filter((s) => cliNames.has(s)).map((s) => `skill "${s}" has the same name as CLI tool "${s}": the skill likely tells the agent to shell out instead of using the dedicated tool`),
		...cliWarnings,
		...cross.diagnostics.map((d) => `${d.tool}: ${d.message}`),
		...result.diagnostics.filter((d) => !crossTools.has(d.tool) && cross.attributions[d.tool]?.kind === "unattributed").map((d) => `${d.tool}: ${d.message}`),
	];
	const files = [
		{
			relPath: "AGENT.md",
			content: renderAgentMd({ description: req.description.trim(), model: req.model?.trim(), tools, skills, extensions, depth: req.depth, systemPrompt: req.systemPrompt }),
		},
		...configFiles.map((f) => ({
			relPath: path.join("tools", `${f.tool}${CONFIG_SUFFIX}`),
			content: JSON.stringify(f.config, null, 2) + "\n",
		})),
		...cliFiles.map((f) => ({
			relPath: path.join("tools", `${f.tool}${CLI_SUFFIX}`),
			content: JSON.stringify(f.config, null, 2) + "\n",
		})),
	];
	return { ok: true, plan: { name, agentsDir: req.scope === "user" ? ctx.userAgentsDir : ctx.projectAgentsDir, files, warnings } };
}

function exists(p: string): boolean {
	try {
		fs.lstatSync(p);
		return true;
	} catch {
		return false;
	}
}

function removeCreatedDirs(createdRoot: string, agentsDir: string): void {
	const root = path.resolve(createdRoot);
	let cur = path.resolve(agentsDir);
	for (;;) {
		const rel = path.relative(root, cur);
		if (rel.startsWith("..") || path.isAbsolute(rel)) return;
		try {
			fs.rmdirSync(cur);
		} catch {
			return;
		}
		if (cur === root) return;
		const parent = path.dirname(cur);
		if (parent === cur) return;
		cur = parent;
	}
}

export function writePlannedAgent(plan: PlannedAgent, force: boolean): ScaffoldResult {
	const finalDir = path.join(plan.agentsDir, plan.name);
	if (exists(finalDir) && !force) {
		return { ok: false, errors: [`agent "${plan.name}" already exists at ${finalDir}; refusing to overwrite. Re-run with force to replace it.`] };
	}
	const suffix = `${process.pid}-${randomBytes(4).toString("hex")}`;
	const tmpDir = path.join(plan.agentsDir, `.${plan.name}.tmp-${suffix}`);
	const oldDir = path.join(plan.agentsDir, `.${plan.name}.old-${suffix}`);
	let createdRoot: string | undefined;
	let movedAside = false;
	let finalCreated = false;
	try {
		createdRoot = fs.mkdirSync(plan.agentsDir, { recursive: true });
		fs.mkdirSync(tmpDir);
		for (const f of plan.files) {
			const target = path.join(tmpDir, f.relPath);
			fs.mkdirSync(path.dirname(target), { recursive: true });
			fs.writeFileSync(target, f.content, { flag: "wx" });
		}
		if (exists(finalDir)) {
			fs.renameSync(finalDir, oldDir);
			movedAside = true;
		}
		fs.mkdirSync(finalDir);
		finalCreated = true;
		for (const entry of fs.readdirSync(tmpDir)) {
			fs.renameSync(path.join(tmpDir, entry), path.join(finalDir, entry));
		}
	} catch (e) {
		const code = (e as NodeJS.ErrnoException).code;
		const raced = code === "EEXIST" && !finalCreated;
		let message = raced
			? `agent "${plan.name}" already exists at ${finalDir}; refusing to overwrite. Re-run with force to replace it.`
			: `failed to write agent "${plan.name}": ${errorMessage(e)}`;
		fs.rmSync(tmpDir, { recursive: true, force: true });
		if (finalCreated) fs.rmSync(finalDir, { recursive: true, force: true });
		if (movedAside) {
			try {
				fs.renameSync(oldDir, finalDir);
			} catch (re) {
				message += `; additionally failed to restore the previous agent (${errorMessage(re)}); it is stranded at ${oldDir}`;
			}
		}
		if (createdRoot && !movedAside) removeCreatedDirs(createdRoot, plan.agentsDir);
		return { ok: false, errors: [message] };
	}
	if (movedAside) fs.rmSync(oldDir, { recursive: true, force: true });
	fs.rmSync(tmpDir, { recursive: true, force: true });
	return { ok: true, paths: plan.files.map((f) => path.join(finalDir, f.relPath)), warnings: plan.warnings };
}

function resolveThroughExisting(p: string): string {
	let cur = path.resolve(p);
	const rest: string[] = [];
	for (;;) {
		try {
			return path.join(fs.realpathSync.native(cur), ...rest.reverse());
		} catch {
			const parent = path.dirname(cur);
			if (parent === cur) return path.resolve(p);
			rest.push(path.basename(cur));
			cur = parent;
		}
	}
}

function within(root: string, target: string): boolean {
	const rel = path.relative(root, target);
	return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

function checkContainment(scope: "user" | "project", agentsDir: string, context: ScaffoldContext): string | null {
	const resolved = resolveThroughExisting(agentsDir);
	const root =
		scope === "project"
			? resolveThroughExisting(context.projectRoot ?? path.dirname(path.dirname(agentsDir)))
			: path.join(resolveThroughExisting(path.dirname(context.userAgentsDir)), path.basename(context.userAgentsDir));
	if (within(root, resolved)) return null;
	return `refusing to write: ${agentsDir} resolves to ${resolved}, outside ${root} (symlink escape)`;
}

export async function scaffoldAgent(input: ScaffoldInput, context: ScaffoldContext): Promise<ScaffoldResult> {
	let planned;
	try {
		planned = await planScaffold(input, context);
	} catch (e) {
		return { ok: false, errors: [`scaffold request invalid: ${errorMessage(e)}`] };
	}
	if (!planned.ok) return planned;
	const escape = checkContainment(input.scope, planned.plan.agentsDir, context);
	if (escape) return { ok: false, errors: [escape] };
	return writePlannedAgent(planned.plan, input?.force === true);
}
