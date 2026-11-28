import { BUILTIN_TOOLS, CAPABILITY_TOOLS, classifyTool, EXEC_HATCHES, type Capability, type Classification } from "./escape-hatches.ts";

export interface TemplateToolInfo {
	capability?: Capability;
	valid: boolean;
}

export interface ConflictInput {
	tools: readonly string[];
	templateTools: Readonly<Record<string, TemplateToolInfo>>;
	cliTools?: readonly string[];
	knownExtensionTools?: Readonly<Record<string, readonly string[]>>;
}

export interface Conflict {
	restrictedTool: string;
	conflictingTool: string;
	kind: Classification["kind"];
	invalidTemplate: boolean;
	message: string;
}

export const CLI_TEMPLATE_TOOL = "cli";

export interface Diagnostic {
	tool: string;
	message: string;
}

export interface ConflictResult {
	valid: boolean;
	conflicts: Conflict[];
	diagnostics: Diagnostic[];
}

export function checkConflicts(input: ConflictInput): ConflictResult {
	const { tools: rawTools, templateTools, knownExtensionTools } = input;
	const tools = [...new Set(rawTools)];
	const conflicts: Conflict[] = [];
	const diagnostics: Diagnostic[] = [];
	const reserved = new Set<string>([...BUILTIN_TOOLS, ...EXEC_HATCHES, ...Object.values(CAPABILITY_TOOLS).flat()]);
	const cliSet = new Set<string>();
	for (const name of input.cliTools ?? []) {
		if (reserved.has(name) || Object.prototype.hasOwnProperty.call(templateTools, name)) {
			if (tools.includes(name)) {
				conflicts.push({
					restrictedTool: name,
					conflictingTool: name,
					kind: "unclassified",
					invalidTemplate: false,
					message: `CLI tool "${name}" collides with a built-in, exec hatch or template-backed tool of the same name, so it cannot be treated as a closed-grammar CLI tool. Ways forward: rename the CLI tool, or drop "${name}" from the agent's tools.`,
				});
			}
			continue;
		}
		cliSet.add(name);
	}
	const cliHeld = tools.filter((t) => cliSet.has(t));
	const isCli = (t: string) => cliSet.has(t);
	const isTemplate = (t: string) =>
		!isCli(t) && t !== CLI_TEMPLATE_TOOL && Object.prototype.hasOwnProperty.call(templateTools, t);
	const restricted = tools.filter(isTemplate);

	for (const cli of cliHeld) {
		for (const t of tools) {
			if (isCli(t)) continue;
			const execHatch = EXEC_HATCHES.includes(t);
			const c = classifyTool(t, { restricted: true, knownExtensionTools });
			const unknown = !execHatch && c.kind === "unclassified" && !isTemplate(t);
			if (!execHatch && !unknown) continue;
			const way = execHatch
				? `drop "${cli}" and run the binary through ${t}, or drop "${t}" and keep "${cli}"`
				: `remove "${t}", or classify it in knownExtensionTools`;
			conflicts.push({
				restrictedTool: cli,
				conflictingTool: t,
				kind: c.kind,
				invalidTemplate: false,
				message: `Tool "${t}" conflicts with CLI tool "${cli}": ${c.reason}, so it can run programs outside the closed grammar of "${cli}". Ways forward: ${way}.`,
			});
		}
	}

	if (restricted.length === 0) {
		for (const t of tools) {
			if (isCli(t)) continue;
			const c = classifyTool(t, { restricted: false, knownExtensionTools });
			if (c.diagnosticOnly) diagnostics.push({ tool: t, message: c.reason });
		}
		return { valid: conflicts.length === 0, conflicts, diagnostics };
	}

	for (const r of restricted) {
		const info = templateTools[r];
		for (const t of tools) {
			if (t === r || isCli(t)) continue;
			const c = classifyTool(t, {
				restricted: true,
				restrictedCapability: info.capability,
				knownExtensionTools,
			});
			if (!c.hatch) continue;
			const backed = Object.prototype.hasOwnProperty.call(templateTools, t);
			if (backed && templateTools[t].valid) continue;
			const invalidTemplate = backed;
			const way = c.kind === "unclassified"
				? `remove "${t}", or classify it in knownExtensionTools`
				: invalidTemplate
				? `fix the invalid tools/${t}.config.json so ${t} is a valid template-backed tool, or drop "${t}" from the agent's tools`
				: `drop "${t}" from the agent's tools, or give ${t} its own tools/${t}.config.json so it is template-backed and restricted too`;
			conflicts.push({
				restrictedTool: r,
				conflictingTool: t,
				kind: c.kind,
				invalidTemplate,
				message: `Tool "${t}" conflicts with restricted tool "${r}": ${c.reason}, so it can bypass the restriction on "${r}". Ways forward: ${way}.`,
			});
		}
	}
	return { valid: conflicts.length === 0, conflicts, diagnostics };
}
