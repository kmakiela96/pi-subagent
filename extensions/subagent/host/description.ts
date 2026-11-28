import * as path from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import type { AgentDefinition } from "../agents/discovery.ts";

export const sanitizeDescription = (text: string): string => {
	const clean = text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim();
	return clean.length > 200 ? `${clean.slice(0, 199)}…` : clean;
};

const userAgentsDir = (): string => {
	try {
		return path.join(getAgentDir(), "agents");
	} catch {
		return "agent directory unavailable";
	}
};

export const buildDescription = (listed: readonly AgentDefinition[], shadowed: ReadonlySet<string> = new Set()): string => {
	const base = [
		"Delegate tasks to specialized subagents that run in isolated child processes with their own context window,",
		"restricted-by-omission tool set, and own system prompt.",
		"Pass `tasks: [{agent, task, cwd?, model?}]`; a single task is a one-element list.",
		`Agent lookup always searches the project's ${CONFIG_DIR_NAME}/agents first, then falls back to ${userAgentsDir()} (default agentScope "both"; a project agent overrides a same-named user agent);`,
		`set agentScope "user" or "project" to narrow to one. Project agents in an untrusted project need user confirmation before running.`,
		"To set thinking effort, add pi's `:level` suffix to the model (`model: provider/id:high` in AGENT.md or per-task `model`; levels off|minimal|low|medium|high|xhigh|max); children don't inherit the parent's level and otherwise use settings.json `defaultThinkingLevel`.",
	].join(" ");
	if (listed.length === 0) return base;
	return `${base}\nAvailable agents:\n${listed.map((a) => `- ${a.name}${a.source === "project" ? " (project)" : ""}${a.source === "user" && shadowed.has(a.name) ? ' (shadowed by a project agent; use agentScope "user")' : ""}: ${sanitizeDescription(a.description)}`).join("\n")}`;
};
