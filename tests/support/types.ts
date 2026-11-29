import type { Static } from "typebox";
import type { SubagentParams as SubagentParamsSchema } from "../../extensions/subagent/host/schema.ts";

export type { AgentDefinition, AgentScope, AgentSource, AgentDiagnostic, AgentDiscoveryResult } from "../../extensions/subagent/agents/discovery.ts";
export type { ResolvedConfig, Timeouts, LoadedConfig } from "../../extensions/subagent/shared/config.ts";
export type { TaskStatus, TaskResult, TaskRequest, UsageStats, DisplayItem } from "../../extensions/subagent/shared/types.ts";
export type { ChildEvent, ChildMessage, ChildContentPart } from "../../extensions/subagent/run/child-event.ts";
export type { PiInvocation } from "../../extensions/subagent/run/invocation.ts";
export type { CliConfig, CliSubcommand } from "../../extensions/subagent/cli/config.ts";
export type { MatchResult } from "../../extensions/subagent/cli/matcher.ts";
export type { ScaffoldInput, ScaffoldContext, ScaffoldResult } from "../../extensions/subagent/scaffold/scaffold.ts";
export type { BudgetName } from "../../extensions/subagent/process/watchdog.ts";
export type { ProcInfo, Snapshot } from "../../extensions/subagent/process/tree.ts";
export type { ToolTemplate, TemplateResolver } from "../../extensions/subagent/tool-templates/registry.ts";
export type { SubagentDetails } from "../../extensions/subagent/host/render.ts";
export type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionCommandContext,
  ExtensionToolContext,
  ExtensionHandler,
  SessionStartEvent,
  ToolDefinition,
  AgentToolResult,
} from "@earendil-works/pi-coding-agent";

export type SubagentParams = Static<typeof SubagentParamsSchema>;
