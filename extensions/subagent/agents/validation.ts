import * as fs from "node:fs";
import * as path from "node:path";
import { validateCliConfig } from "../cli/config.ts";
import type { AgentDefinition } from "./discovery.ts";
import { type Attribution, checkCrossList, type CrossListDiagnostic, unattributedMessage } from "../policy/cross-list.ts";
import { checkDepthRules, renderDepthViolation } from "../policy/depth.ts";
import { checkConflicts, type TemplateToolInfo } from "../policy/conflict-rule.ts";
import { errorMessage } from "../shared/errors.ts";
import {
	listTemplateNames,
	listToolConfigFiles,
	loadTemplateAndValidateConfig,
	NoTemplateError,
	restrictedToolInfo,
	type TemplateResolver,
	type ToolConfigEntry,
	CONFIG_SUFFIX,
	CLI_SUFFIX,
	DEFAULT_TEMPLATES_DIR,
} from "../tool-templates/registry.ts";

export interface DispatchValidationOptions {
	knownExtensionTools?: Readonly<Record<string, readonly string[]>>;
	resolver?: TemplateResolver;
	maxDepth: number;
	toolIdleMs?: number;
	toolIdleMsFor?: (agent: AgentDefinition) => number | undefined;
}

export interface AgentToolValidation {
	errors: string[];
	templateTools: string[];
	cliTools: string[];
	diagnostics: CrossListDiagnostic[];
	attributions: Record<string, Attribution>;
}

export async function validateAgentToolConfigs(agent: AgentDefinition, opts: DispatchValidationOptions): Promise<string[]> {
	return (await decideAgentToolConfigs(agent, opts)).errors;
}

interface ToolListing {
	files: string[];
	entries: ToolConfigEntry[];
	cliEntries: ToolConfigEntry[];
	strays: string[];
}

const emptyListing = (): ToolListing => ({ files: [], entries: [], cliEntries: [], strays: [] });

export async function decideAgentToolConfigs(
	agent: AgentDefinition,
	opts: DispatchValidationOptions,
): Promise<AgentToolValidation> {
	const toolsDir = path.join(agent.dir, "tools");
	let listing: ToolListing = emptyListing();
	try {
		listing = listToolConfigFiles(toolsDir);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
			return {
				errors: [`${toolsDir}: cannot read the tools directory (${errorMessage(e)}); refusing rather than ignoring tool configuration`],
				templateTools: [],
				cliTools: [],
				diagnostics: [],
				attributions: {},
			};
		}
	}
	const errors: string[] = [];
	for (const stray of listing.strays) {
		errors.push(`${stray}: unexpected entry in the tools directory; expected only regular files named <tool>${CONFIG_SUFFIX} or <tool>${CLI_SUFFIX}`);
	}
	const templateTools: Record<string, TemplateToolInfo> = {};
	for (const entry of listing.entries) {
		if (!agent.tools.includes(entry.tool)) {
			errors.push(
				`${entry.path}: configures tool "${entry.tool}" which is absent from the tools: list of ${agent.agentFile} (${agent.tools.join(", ") || "empty"}). ` +
					`Ways forward: add "${entry.tool}" to tools:, or delete the config file.`,
			);
			continue;
		}
		try {
			const { template } = await loadTemplateAndValidateConfig(entry.path, opts.resolver);
			templateTools[entry.tool] = restrictedToolInfo(template);
		} catch (e) {
			const msg = errorMessage(e);
			errors.push(`${entry.path}: ${msg}`);
			if (!(e instanceof NoTemplateError)) {
				templateTools[entry.tool] = { valid: false };
			}
		}
	}
	const toolIdleMs = opts.toolIdleMs ?? opts.toolIdleMsFor?.(agent);
	const templateNames = listTemplateNames(opts.resolver?.dir ?? DEFAULT_TEMPLATES_DIR);
	const cliBinaryOf: Record<string, string> = {};
	for (const entry of listing.cliEntries) {
		let data: unknown;
		try {
			data = JSON.parse(fs.readFileSync(entry.path, "utf-8"));
		} catch (e) {
			errors.push(`${entry.path}: cannot read CLI config as JSON (${errorMessage(e)}); expected a JSON object`);
			continue;
		}
		const checked = validateCliConfig(entry.path, data, {
			agentTools: agent.tools,
			templateNames,
			knownExtensionTools: opts.knownExtensionTools,
			toolIdleMs,
			checkBinary: true,
		});
		errors.push(...checked.errors);
		if (checked.realpath) cliBinaryOf[entry.tool] = checked.realpath;
	}
	const cliTools = listing.cliEntries.map((e) => e.tool).filter((t) => agent.tools.includes(t));
	const result = checkConflicts({
		tools: agent.tools,
		templateTools,
		cliTools,
		knownExtensionTools: opts.knownExtensionTools,
	});
	for (const c of result.conflicts) {
		if (c.invalidTemplate) continue;
		errors.push(`${agent.agentFile}: ${c.message}`);
	}
	if (agent.depth.kind === "invalid") {
		errors.push(`${agent.agentFile}: ${agent.depth.problem}`);
	} else {
		for (const v of checkDepthRules({
			depth: agent.depth.value,
			tools: agent.tools,
			maxDepth: opts.maxDepth,
			exemptTools: [...listing.entries.map((e) => e.tool), ...cliTools],
			knownExtensionTools: opts.knownExtensionTools,
		})) {
			errors.push(`${agent.agentFile}: ${renderDepthViolation(v)}`);
		}
	}
	const backed = listing.entries.map((e) => e.tool).filter((t) => agent.tools.includes(t));
	const cross = checkCrossList({
		tools: agent.tools,
		extensions: agent.extensions,
		templateTools: backed,
		cliTools,
		knownExtensionTools: opts.knownExtensionTools,
	});
	for (const e of cross.errors) errors.push(`${agent.agentFile}: ${e}`);
	for (const [tool, a] of Object.entries(cross.attributions)) if (a.kind === "cli" && cliBinaryOf[tool]) a.binary = cliBinaryOf[tool];
	const seen = new Set<string>();
	const diagnostics: CrossListDiagnostic[] = [];
	for (const d of cross.diagnostics) {
		seen.add(d.tool);
		diagnostics.push(d);
	}
	for (const d of result.diagnostics) {
		if (seen.has(d.tool) || cross.attributions[d.tool]?.kind !== "unattributed") continue;
		seen.add(d.tool);
		diagnostics.push({ tool: d.tool, message: unattributedMessage(d.tool) });
	}
	return {
		errors,
		templateTools: listing.entries.map((e) => e.tool),
		cliTools,
		diagnostics,
		attributions: cross.attributions,
	};
}

export interface DispatchValidation {
	problem: string | null;
	templateTools: Map<string, string[]>;
	cliTools: Map<string, string[]>;
	attributions: Map<string, Record<string, Attribution>>;
}

export async function validateDispatchAgentsDetailed(
	agents: readonly AgentDefinition[],
	opts: DispatchValidationOptions,
): Promise<DispatchValidation> {
	const problems: string[] = [];
	const templateTools = new Map<string, string[]>();
	const cliTools = new Map<string, string[]>();
	const attributions = new Map<string, Record<string, Attribution>>();
	for (const agent of agents) {
		const decided = await decideAgentToolConfigs(agent, opts);
		for (const e of decided.errors) problems.push(`agent "${agent.name}": ${e}`);
		templateTools.set(agent.name, decided.templateTools);
		cliTools.set(agent.name, decided.cliTools);
		attributions.set(agent.name, decided.attributions);
	}
	const problem =
		problems.length === 0
			? null
			: `subagent: refusing the whole dispatch before spawning anything; ${problems.length} tool configuration problem(s):\n${problems.map((p) => `- ${p}`).join("\n")}`;
	return { problem, templateTools, cliTools, attributions };
}
