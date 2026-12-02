import { type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, getAgentDir, VERSION } from "@earendil-works/pi-coding-agent";
import { type AgentDiagnostic, discoverAgents } from "./agents/discovery.ts";
import { decideAgentToolConfigs } from "./agents/validation.ts";
import { ConfigError, configFilePath, configFromLimits, DEFAULT_CONFIG, type LoadedConfig, loadConfig } from "./shared/config.ts";
import { resolvePiInvocation } from "./dispatch.ts";
import { findUnclassifiedBuiltins } from "./policy/escape-hatches.ts";
import { buildDescription } from "./host/description.ts";
import { modelIsKnown } from "./host/models.ts";
import { createSubagentTool } from "./host/subagent-tool.ts";
import { resolveNestingMode } from "./shared/nesting.ts";
import { runScaffoldCommand, runScaffoldTool, ScaffoldParams } from "./scaffold/entry.ts";
import { isSupportedPlatform, POSIX_ONLY_MESSAGE } from "./process/watchdog.ts";
import { errorMessage } from "./shared/errors.ts";
import { isProjectAffirmativelyTrusted } from "./shared/trust.ts";
import { checkSkillNames } from "./run/resources.ts";

function assertNever(x: never): never {
	throw new Error(`unhandled nesting mode ${JSON.stringify(x)}`);
}

export const VERIFIED_PI_VERSION = "1.6.1";

export function versionNotice(running: string, verified: string = VERIFIED_PI_VERSION): string | null {
	if (running === verified) return null;
	return `subagent: running pi ${running}, verified against ${verified} — behavior this extension depends on may have changed`;
}

export default function (pi: ExtensionAPI) {
	const mode = resolveNestingMode();
	switch (mode.kind) {
		case "leaf":
			return;
		case "rejected":
			process.stderr.write("subagent: dispatcher not loaded: the nesting context received from the dispatching session was rejected\n");
			return;
		case "top-level":
		case "dispatcher":
			break;
		default:
			return assertNever(mode);
	}
	const nesting = mode.kind === "dispatcher" ? mode.context : undefined;

	const invocationResult = resolvePiInvocation();
	let config: LoadedConfig | null = null;
	let configError: string | null = null;
	let configPath = "subagent.json (agent directory could not be resolved)";
	try {
		if (nesting) {
			configPath = "the nesting context received from the dispatching session";
			config = configFromLimits(nesting.limits);
		} else {
			configPath = configFilePath();
			config = loadConfig();
		}
	} catch (e) {
		if (e instanceof ConfigError) configError = e.message;
		else configError = `${configPath}: ${errorMessage(e)}`;
	}

	const startupNotices: string[] = [];
	if (!isSupportedPlatform()) startupNotices.push(POSIX_ONLY_MESSAGE);
	if (!invocationResult.ok) startupNotices.push(`subagent: ${invocationResult.error}`);
	if (configError) startupNotices.push(`subagent: ${configError}`);
	const notice = nesting ? null : versionNotice(VERSION);
	if (notice) startupNotices.push(notice);

	const report = (ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "warning") => {

		ctx.ui.notify(message, level);
		if (!ctx.hasUI) process.stderr.write(`${message}\n`);
	};

	const enumerateBuiltins = (ctx: ExtensionContext): string[] => {
		try {
			return pi
				.getAllTools()
				.filter((t) => t.sourceInfo.source === "builtin")
				.map((t) => t.name);
		} catch (e) {
			report(ctx, `subagent: could not enumerate built-in tools, skipping the built-in drift check (${errorMessage(e)})`, "warning");
			return [];
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		for (const notice of startupNotices) report(ctx, notice, "warning");
		const note: typeof report = nesting ? () => {} : report;

		const builtinNames = nesting ? [] : enumerateBuiltins(ctx);
		for (const name of findUnclassifiedBuiltins(builtinNames)) {
			report(ctx, `subagent: built-in tool "${name}" — unclassified tool — escape-hatch status unknown`, "warning");
		}

		let userDiscovery: ReturnType<typeof discoverAgents>;
		let projectDiscovery: ReturnType<typeof discoverAgents>;
		try {
			userDiscovery = discoverAgents(ctx.cwd, "user");
			projectDiscovery = discoverAgents(ctx.cwd, "project");
		} catch (e) {
			report(ctx, `subagent: agent discovery failed, no agents are listed (${errorMessage(e)})`, "error");
			try {
				pi.registerTool({ ...toolDefinition, description: buildDescription([]) });
			} catch {}
			return;
		}
		const allAgents = [...userDiscovery.agents, ...projectDiscovery.agents];
		const diags: AgentDiagnostic[] = [...userDiscovery.diagnostics, ...projectDiscovery.diagnostics];
		const modelWarnings: AgentDiagnostic[] = [];
		for (const agent of allAgents) {
			if (agent.model && !modelIsKnown(ctx, agent.model)) {
				modelWarnings.push({
					path: agent.agentFile,
					reason: `model "${agent.model}" is not among the models available to this session; the agent is still listed but dispatching it will fail until the model is available`,
				});
			}
		}
		for (const d of diags) note(ctx, `subagent: skipped ${d.path} — ${d.reason}`, "warning");
		for (const d of modelWarnings) note(ctx, `subagent: ${d.path} — ${d.reason}`, "warning");

		try {
			for (const { agent, errors } of await checkSkillNames(allAgents, ctx.cwd, getAgentDir())) {
				for (const err of errors) {
					note(ctx, `subagent: ${agent.agentFile} — ${err}; dispatching agent "${agent.name}" will fail until this is fixed`, "warning");
				}
			}
		} catch (e) {
			note(ctx, `subagent: could not check agent skills: names (${errorMessage(e)})`, "warning");
		}

		const quarantined = new Set<string>();
		for (const agent of allAgents) {
			const decided = await decideAgentToolConfigs(agent, {
				knownExtensionTools: config?.base.knownExtensionTools,
				maxDepth: (config?.base ?? DEFAULT_CONFIG).maxDepth,
				toolIdleMs: (config?.forAgent(agent.name) ?? DEFAULT_CONFIG).timeouts.toolIdleMs,
			});
			const problems = decided.errors;
			if (problems.length === 0) {
				for (const d of decided.diagnostics) {
					note(ctx, `subagent: ${agent.agentFile} — ${d.message}`, "warning");
				}
				continue;
			}
			quarantined.add(`${agent.source}:${agent.name}`);
			note(
				ctx,
				`subagent: quarantined agent "${agent.name}" (${agent.agentFile}) — withheld from the tool description and refused at dispatch until fixed:\n${problems.map((p) => `- ${p}`).join("\n")}`,
				"warning",
			);
		}
		const projectTrusted = isProjectAffirmativelyTrusted(ctx, getAgentDir());
		const projectListable = projectTrusted ? projectDiscovery.agents.filter((a) => !quarantined.has(`${a.source}:${a.name}`)) : [];
		const shadowing = new Set(projectDiscovery.agents.map((a) => a.name));
		const shadowed = new Set<string>();
		const userListed = userDiscovery.agents
			.filter((a) => !quarantined.has(`${a.source}:${a.name}`))
			.filter((a) => {
				if (shadowing.has(a.name)) shadowed.add(a.name);
				return !(projectTrusted && !quarantined.has(`project:${a.name}`) && shadowing.has(a.name));
			});
		const listed = [...projectListable, ...userListed];
		try {
			pi.registerTool({ ...toolDefinition, description: buildDescription(listed, shadowed) });
		} catch (e) {
			try {
				pi.registerTool(toolDefinition);
			} catch {}
			report(
				ctx,
				`subagent: could not rebuild the tool description with the available agents (${errorMessage(e)}); the load-time registration stays in effect and dispatch-time refusal of quarantined agents still applies`,
				"warning",
			);
		}
	});

	const toolDefinition = createSubagentTool({ config, configError, invocationResult, nesting });
	pi.registerTool(toolDefinition);
	if (nesting) return;

	const hostEnv = (ctx: ExtensionContext) => ({
		cwd: ctx.cwd,
		hasUI: ctx.hasUI === true,
		isProjectTrusted: () => ctx.isProjectTrusted(),
		ui: ctx.ui,
		knownExtensionTools: config?.base.knownExtensionTools,
		config: config ?? undefined,
	});

	pi.registerTool({
		name: "scaffold_agent",
		label: "Scaffold agent",
		description: [
			"Create a subagent definition (AGENT.md plus per-tool config files) in the user agents directory or, with scope project, in the project's .pi/agents.",
			'Per-tool restrictions go in templateConfigs as a map from tool name to config, e.g. {"write": {"blockedPaths": ["src/**"]}}; the tool must also be listed in tools.',
			'A key that is not a template name is a CLI tool config ({"binary": "/abs/path", "subcommands": {"issue view": {"positionals": {"min": 1, "max": 1}}}}, optional description, timeoutMs, maxOutputBytes, killGraceMs, timeoutSlackMs), written as tools/<name>.cli.json.',
			"Conflicting requests (for example a restricted write alongside bash or edit) are refused and nothing is written.",
			"An existing agent is never overwritten unless force is true. Project scope needs a trusted project or user approval.",
		].join(" "),
		parameters: ScaffoldParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const { text, isError } = await runScaffoldTool(params, hostEnv(ctx));
			return { content: [{ type: "text" as const, text }], details: {}, isError };
		},
	});

	pi.registerCommand("scaffold-agent", {
		description: "Create a subagent definition: name [--scope project] [--description ...] [--tools a,b] [--block-write globs] [--cli-json json] [--force]",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const { text, isError } = await runScaffoldCommand(args, hostEnv(ctx));
			ctx.ui.notify(text, isError ? "error" : "info");
			if (!ctx.hasUI) (isError ? process.stderr : process.stdout).write(`${text}\n`);
		},
	});
}

export { DEFAULT_CONFIG };
