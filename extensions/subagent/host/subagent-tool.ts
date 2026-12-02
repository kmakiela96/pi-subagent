import { getAgentDir, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Static } from "typebox";
import type { AgentDefinition, AgentScope } from "../agents/discovery.ts";
import { errorMessage } from "../shared/errors.ts";
import { DISPATCHER_TOOL } from "../shared/names.ts";
import { isProjectAffirmativelyTrusted } from "../shared/trust.ts";
import { markIncomplete, type TaskRequest, type TaskResult, type TaskStatus } from "../shared/types.ts";
import type { LoadedConfig } from "../shared/config.ts";
import { validateDispatchAgentsDetailed } from "../agents/validation.ts";
import { mapWithConcurrency } from "../run/concurrency.ts";
import type { PiInvocation, resolvePiInvocation } from "../run/invocation.ts";
import { newRunningResult } from "../run/spawn.ts";
import { runTaskWithSelf } from "../dispatch.ts";
import { depthReceivedByChildren, topLevelReceivedDepth } from "../policy/depth.ts";
import { defaultBudgetOwner } from "../process/budget-owner.ts";
import { type BudgetAccess, budgetAccessFor, isBudgetEngaged } from "../run/budget-access.ts";
import { guardDispatch } from "../run/budget-guard.ts";
import type { DispatchNesting } from "../run/nesting-context.ts";
import { limitsFromConfig } from "../shared/config.ts";
import type { NestingContext } from "../shared/nesting.ts";
import { containmentRoot } from "../shared/paths.ts";
import { discoverAgents } from "../agents/discovery.ts";
import { capText, formatDuration, formatTaskSection } from "../run/output.ts";
import { isSupportedPlatform, POSIX_ONLY_MESSAGE } from "../process/watchdog.ts";
import { nestedPreflight, type NestedPreflightResult } from "./nested-preflight.ts";
import { startDispatchHeartbeat } from "./heartbeat.ts";
import { buildDescription } from "./description.ts";
import { modelIsKnown, normModel } from "./models.ts";
import { renderCall, renderResult, type SubagentDetails } from "./render.ts";
import { SubagentParams, type TaskItem } from "./schema.ts";

export interface SubagentToolDeps {
	config: LoadedConfig | null;
	configError: string | null;
	invocationResult: ReturnType<typeof resolvePiInvocation>;
	nesting?: NestingContext;
	budget?: BudgetAccess;
}

export function createSubagentTool({ config, configError, invocationResult, nesting, budget }: SubagentToolDeps): ToolDefinition<typeof SubagentParams> {
	const execute: ToolDefinition<typeof SubagentParams>["execute"] = async (_toolCallId, params, signal, onUpdate, ctx) => {
		const agentScope: AgentScope = params.agentScope ?? "both";
		if (configError) {
			return {
				content: [{ type: "text" as const, text: `subagent: configuration is invalid, refusing to dispatch.\n${configError}` }],
				details: { agentScope, projectAgentsDir: null, configPath: null, results: [] },
				isError: true,
			};
		}
		const discovery = discoverAgents(ctx.cwd, agentScope);
		const agentDir = getAgentDir();

		const makeDetails = (results: TaskResult[]): SubagentDetails => ({
			agentScope,
			projectAgentsDir: discovery.projectAgentsDir,
			configPath: config?.sourcePath ?? null,
			results,
		});

		const fail = (text: string, results: TaskResult[] = []) => ({
			content: [{ type: "text" as const, text }],
			details: makeDetails(results),
			isError: true,
		});

		if (!config) return fail("subagent: configuration was not loaded");
		if (!invocationResult.ok) return fail(`subagent: ${invocationResult.error}`);
		if (!isSupportedPlatform()) return fail(`subagent: ${POSIX_ONLY_MESSAGE}`);
		const cfg = config;
		const invocation: PiInvocation = invocationResult.invocation;

		if (
			params.tasks?.length &&
			(params.agent !== undefined || params.task !== undefined || params.cwd !== undefined || params.model !== undefined)
		) {
			return fail("subagent: provide either tasks: [{agent, task}] or a single agent/task, not both");
		}

		const requests: TaskRequest[] = params.tasks?.length
			? params.tasks.map((t: Static<typeof TaskItem>) => ({ agent: t.agent, task: t.task, cwd: t.cwd, model: normModel(t.model) }))
			: params.agent && params.task
				? [{ agent: params.agent, task: params.task, cwd: params.cwd, model: normModel(params.model) }]
				: [];

		const available = discovery.agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
		if (requests.length === 0) {
			return fail(`subagent: provide tasks: [{agent, task}]. Available agents: ${available}`);
		}

		const participating = [...new Set(requests.map((r) => r.agent))].map((n) => cfg.forAgent(n));
		const limits = {
			maxTasks: Math.min(config.base.maxTasks, ...participating.map((c) => c.maxTasks)),
			maxConcurrency: Math.min(config.base.maxConcurrency, ...participating.map((c) => c.maxConcurrency)),
			batchAbsoluteMs: Math.min(
				config.base.timeouts.batchAbsoluteMs,
				...participating.map((c) => c.timeouts.batchAbsoluteMs),
			),
		};
		if (requests.length > limits.maxTasks) {
			return fail(`subagent: ${requests.length} tasks exceeds maxTasks (${limits.maxTasks})`);
		}

		const byName = new Map<string, AgentDefinition>(discovery.agents.map((a) => [a.name, a]));
		const resolved = new Map<string, AgentDefinition>();
		for (const req of requests) {
			const agent = byName.get(req.agent);
			if (!agent) return fail(`subagent: unknown agent "${req.agent}". Available agents: ${available}`);
			resolved.set(agent.name, agent);

			if (req.model === undefined && agent.model && !modelIsKnown(ctx, agent.model)) {
				return fail(
					`subagent: agent "${agent.name}" declares model "${agent.model}", which is not available to this session. ` +
						`Without this check the dispatch would silently have fallen back to the calling session's model.`,
				);
			}
		}

		const projectRequested = [...new Set(requests.map((r) => r.agent))]
			.map((n) => resolved.get(n))
			.filter((a): a is AgentDefinition => a?.source === "project");
		const localTrust = nesting ? nesting.trusted : isProjectAffirmativelyTrusted(ctx, agentDir);
		if (projectRequested.length > 0 && !localTrust) {
			if (nesting || !ctx.hasUI) {
				return fail(
					`subagent: project-local agents (${projectRequested.map((a) => a.name).join(", ")}) require an affirmatively trusted project; this run cannot prompt.`,
				);
			}
			if (config.base.confirmProjectAgents) {
				const ok = await ctx.ui.confirm(
					"Run project-local agents?",
					`Agents: ${projectRequested.map((a) => a.name).join(", ")}\n` +
						`Source: ${discovery.projectAgentsDir ?? "(unknown)"}\n\n` +
						"Project agent definitions are repo-controlled. Only continue for trusted repositories.",
				);
				if (!ok) return fail("subagent: canceled — project-local agents not approved.");
			} else if (typeof ctx.ui.notify === "function") {
				ctx.ui.notify(
					`running project agents (${projectRequested.map((a) => a.name).join(", ")}) from ${discovery.projectAgentsDir ?? "(unknown)"}; confirmation disabled by confirmProjectAgents`,
					"warning",
				);
			}
		}

		const validation = await validateDispatchAgentsDetailed(
			[...new Set(requests.map((r) => r.agent))].flatMap((n) => resolved.get(n) ?? []),
			{
				knownExtensionTools: config.base.knownExtensionTools,
				maxDepth: config.base.maxDepth,
				toolIdleMsFor: (a) => cfg.forAgent(a.name).timeouts.toolIdleMs,
			},
		);
		if (validation.problem) return fail(validation.problem);
		const templateToolsByAgent = validation.templateTools;
		const fallbackModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
		let preflight: NestedPreflightResult | undefined;
		if (nesting) {
			preflight = nestedPreflight({ nesting, requests, resolved, configFor: (n) => cfg.forAgent(n), cwd: ctx.cwd, fallbackModel });
			if (preflight.kind === "refused") return fail(preflight.message);
		}
		const checkedProfiles = preflight?.kind === "ok" ? preflight.profiles : undefined;

		const results: TaskResult[] = requests.map((req, i) => newRunningResult(i, req));

		const batchDeadline = Math.min(Date.now() + limits.batchAbsoluteMs, nesting?.deadlineAt ?? Infinity);
		const dispatchNesting: DispatchNesting = {
			receivedDepth: nesting ? depthReceivedByChildren(nesting.remainingDepth) : topLevelReceivedDepth(cfg.base.maxDepth),
			limits: limitsFromConfig(cfg),
			containmentRoot: nesting?.containmentRoot ?? containmentRoot(ctx.cwd),
			restrictedByAllowlist: nesting?.restrictedByAllowlist ?? false,
			trusted: localTrust,
			budget: nesting?.budget ?? null,
			containment: nesting ? { kind: "inherited", root: nesting.containmentRoot } : { kind: "top-level" },
			parentProfile: nesting?.profile ?? null,
		};

		const budgetAccess =
			budget ??
			budgetAccessFor(
				nesting,
				defaultBudgetOwner,
				{ capacity: cfg.base.maxLiveSessions, leafReserve: cfg.base.leafReserve },
				isBudgetEngaged(nesting, cfg.base, discovery.agents),
			);
		const guarded = await guardDispatch(budgetAccess, signal);
		if (!guarded.ok) return fail(guarded.message, results);
		const { guard } = guarded;
		const dispatchSignal = guard.signal;

		const emit = () => {
			if (!onUpdate) return;
			const done = results.filter((r) => !r.running).length;
			const running = results.length - done;
			const lines = results.map((r) =>
				r.running
					? `${r.agent}: running (idle ${formatDuration(Date.now() - r.lastEventAt)})`
					: `${r.agent}: ${r.status} (${formatDuration(r.elapsedMs)})`,
			);
			onUpdate({
				content: [{ type: "text", text: `${done}/${results.length} done, ${running} running\n${lines.join("\n")}` }],
				details: makeDetails(results.map((r) => ({ ...r, displayItems: r.displayItems.map((d) => ({ ...d })) }))),
			});
		};

		const stopHeartbeat = startDispatchHeartbeat({ nested: nesting, onUpdate, signal: dispatchSignal, usage: () => results.map((r) => r.usage) });
		try {
			await mapWithConcurrency(
				requests,
				limits.maxConcurrency,
				async (req, i) => {
					const agent = resolved.get(req.agent);
					if (!agent) throw new Error(`unresolved agent ${req.agent}`);
					return runTaskWithSelf({
						invocation,
						agent,
						request: req,
						index: i,
						parentCwd: ctx.cwd,
						agentDir,
						config: cfg.forAgent(agent.name),
						isModelKnown: (id: string) => modelIsKnown(ctx, id),
						fallbackModel,
						checkedProfile: checkedProfiles?.get(req),
						signal: dispatchSignal,
						batchDeadline,
						onUpdate: emit,
						result: results[i],
						validatedTemplateTools: templateToolsByAgent.get(agent.name),
						attributions: validation.attributions.get(agent.name),
						knownExtensionTools: cfg.base.knownExtensionTools,
						nesting: dispatchNesting,
						budget: budgetAccess,
					});
				},
				{
					stopReason: (): TaskStatus | null => {
						if (dispatchSignal.aborted) return "aborted";
						if (Date.now() >= batchDeadline) return "timeout:batchAbsoluteMs";
						return null;
					},
					onError: (_req, i, e) => {
						const r = results[i];
						r.status = "failed";
						r.running = false;
						r.usage = markIncomplete(r.usage);
						r.error = errorMessage(e);
						emit();
						return r;
					},
					onSkipped: (_req, i, reason) => {
						const r = results[i];
						r.status = reason;
						r.running = false;
						r.elapsedMs = 0;
						r.error =
							reason === "aborted"
								? "not started: the dispatch was aborted"
								: "not started: the batch deadline had already expired";
						emit();
						return r;
					},
				},
			);
		} finally {
			stopHeartbeat();
		}
		guard.annotate(results);
		guard.dispose();
		emit();

		const sections = results.map((r) => {
			const agentCfg = cfg.forAgent(r.agent);
			const raw =
				r.retainedText && r.status !== "ok" && r.error
					? `${r.retainedText}\n\nerror: ${r.error}`
					: r.retainedText || r.error || r.stderr || "(no output)";
			const capped = capText(raw, agentCfg.outputCapBytes);
			return formatTaskSection({
				index: r.index,
				total: results.length,
				agent: r.agent,
				status: r.status,
				elapsedMs: r.elapsedMs,
				truncated: capped.truncated || r.retainedTruncated,
				usage: r.usage,
				model: r.model,
				body: capped.text + (r.forcedNoContextFiles ? "\n\n[context files were force-suppressed: cwd was admitted by cwdAllowlist, not by containment]" : ""),
			});
		});

		const okCount = results.filter((r) => r.status === "ok").length;
		const anyBad = okCount !== results.length;
		return {
			content: [
				{
					type: "text",
					text: `subagent: ${okCount}/${results.length} ok\n\n${sections.join("\n\n---\n\n")}`,
				},
			],
			details: makeDetails(results),
			isError: anyBad,
		};
	};

	return {
		name: DISPATCHER_TOOL,
		label: "Subagent",
		description: buildDescription([]),
		parameters: SubagentParams,
		execute,
		renderCall,
		renderResult,
	};
}
