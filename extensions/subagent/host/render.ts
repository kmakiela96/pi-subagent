import { getMarkdownTheme, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import type { AgentScope } from "../agents/discovery.ts";
import type { DisplayItem, TaskResult } from "../dispatch.ts";
import { emptyUsage, formatDuration, formatUsage, type UsageStats } from "../run/output.ts";
import type { SubagentParams } from "./schema.ts";

const COLLAPSED_ITEM_COUNT = 10;

export interface SubagentDetails {
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	configPath: string | null;
	results: TaskResult[];
}

export function formatProvenance(r: Pick<TaskResult, "toolProvenance" | "envPins" | "provenanceNotes">): string {
	const prov = Object.entries(r.toolProvenance ?? {});
	const notes = r.provenanceNotes ?? [];
	if (prov.length === 0 && notes.length === 0) return "";
	const pins = Object.entries(r.envPins ?? {}).map(([k, v]) => `${k}=${v}`);
	let text = `Provenance: ${prov.map(([t, a]) => `${t}=${a}`).join(", ")}`;
	if (pins.length > 0) text += ` | env pins: ${pins.join(", ")}`;
	for (const note of notes) text += `\nNote: ${note}`;
	return text;
}

type SubagentTool = ToolDefinition<typeof SubagentParams>;

export const renderCall: NonNullable<SubagentTool["renderCall"]> = (args, theme) => {
	const scope = args.agentScope ?? "both";
	const tasks: Array<{ agent: string; task: string }> = args.tasks?.length
		? args.tasks
		: args.agent
			? [{ agent: args.agent, task: args.task ?? "" }]
			: [];
	let text =
		theme.fg("toolTitle", theme.bold("subagent ")) +
		theme.fg("accent", `${tasks.length} task${tasks.length === 1 ? "" : "s"}`) +
		theme.fg("muted", ` [${scope}]`);
	for (const t of tasks.slice(0, 3)) {
		const preview = t.task.length > 50 ? `${t.task.slice(0, 50)}...` : t.task;
		text += `\n  ${theme.fg("accent", t.agent)}${theme.fg("dim", ` ${preview}`)}`;
	}
	if (tasks.length > 3) text += `\n  ${theme.fg("muted", `... +${tasks.length - 3} more`)}`;
	return new Text(text, 0, 0);
};

export const renderResult: NonNullable<SubagentTool["renderResult"]> = (result, { expanded }, theme) => {
	const details = result.details as SubagentDetails | undefined;
	if (!details || details.results.length === 0) {
		const first = result.content[0];
		return new Text(first?.type === "text" ? first.text : "(no output)", 0, 0);
	}

	const statusColor = (r: TaskResult) =>
		r.running
			? theme.fg("warning", "⏳")
			: r.status === "ok"
				? theme.fg("success", "✓")
				: r.status.startsWith("timeout")
					? theme.fg("warning", "⏱")
					: theme.fg("error", "✗");

	const total: UsageStats = emptyUsage();
	for (const r of details.results) {
		total.input += r.usage.input;
		total.output += r.usage.output;
		total.cacheRead += r.usage.cacheRead;
		total.cacheWrite += r.usage.cacheWrite;
		total.cost += r.usage.cost;
		total.turns += r.usage.turns;
	}

	const renderItems = (items: DisplayItem[], limit?: number) => {
		const shown = limit ? items.slice(-limit) : items;
		const skipped = limit && items.length > limit ? items.length - limit : 0;
		let text = "";
		if (skipped > 0) text += theme.fg("muted", `... ${skipped} earlier items\n`);
		for (const item of shown) {
			if (item.type === "toolCall") {
				text += `${theme.fg("muted", "→ ")}${theme.fg("accent", item.name)}${theme.fg("dim", ` ${JSON.stringify(item.args).slice(0, 60)}`)}\n`;
			} else {
				const preview = expanded ? item.text : item.text.split("\n").slice(0, 3).join("\n");
				text += `${theme.fg("toolOutput", preview)}\n`;
			}
		}
		return text.trimEnd();
	};

	if (expanded) {
		const container = new Container();
		const mdTheme = getMarkdownTheme();
		for (const r of details.results) {
			container.addChild(
				new Text(
					`${statusColor(r)} ${theme.fg("toolTitle", theme.bold(r.agent))} ${theme.fg("muted", `[${r.status}]`)} ${theme.fg("dim", formatDuration(r.elapsedMs))}`,
					0,
					0,
				),
			);
			container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));
			if (r.error) container.addChild(new Text(theme.fg("error", `Error: ${r.error}`), 0, 0));
			const items = renderItems(r.displayItems);
			if (items) container.addChild(new Text(items, 0, 0));
			if (r.retainedText.trim()) {
				container.addChild(new Spacer(1));
				container.addChild(new Markdown(r.retainedText.trim(), 0, 0, mdTheme));
			}
			const prov = formatProvenance(r);
			if (prov) container.addChild(new Text(theme.fg("dim", prov), 0, 0));
			const usage = formatUsage(r.usage, r.model);
			if (usage) container.addChild(new Text(theme.fg("dim", usage), 0, 0));
			container.addChild(new Spacer(1));
		}
		const totals = formatUsage(total);
		if (totals) container.addChild(new Text(theme.fg("dim", `Total: ${totals}`), 0, 0));
		return container;
	}

	let text = "";
	for (const r of details.results) {
		const elapsed = formatDuration(r.elapsedMs);
		const since = r.running ? theme.fg("dim", ` idle ${formatDuration(Date.now() - r.lastEventAt)}`) : "";
		text += `${statusColor(r)} ${theme.fg("accent", r.agent)} ${theme.fg("muted", `[${r.running ? "running" : r.status}]`)} ${theme.fg("dim", elapsed)}${since}\n`;
		const items = renderItems(r.displayItems, COLLAPSED_ITEM_COUNT);
		if (items) text += `${items}\n`;
	}
	const totals = formatUsage(total);
	if (totals) text += theme.fg("dim", `Total: ${totals}`);
	text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
	return new Text(text, 0, 0);
};
