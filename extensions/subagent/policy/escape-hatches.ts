import { DISPATCHER_TOOL } from "../shared/names.ts";
import { globToRegExp, normalizePath } from "../shared/paths.ts";
export type Capability = "read" | "write" | "search" | "list" | "index" | "exec";

export const INDEX_TOOL = "ck_index";

const UNIVERSAL_REASONS: Readonly<Record<string, string>> = {
	codemode: "codemode is a universal escape hatch: it runs scripts that can call every callable tool, including MCP tools outside --tools",
	tool_search: "tool_search is a universal escape hatch: it discovers and activates tools, including MCP tools outside --tools",
};
export const WRITE_HATCHES: readonly string[] = ["edit"];

export const BUILTIN_EXEC_CLASS: Readonly<Record<string, "exec-hatch" | "no-exec">> = {
	bash: "exec-hatch",
	codemode: "exec-hatch",
	edit: "no-exec",
	find: "no-exec",
	grep: "no-exec",
	ls: "no-exec",
	powershell: "exec-hatch",
	read: "no-exec",
	tool_search: "exec-hatch",
	write: "no-exec",
};

export const BUILTIN_TOOLS: readonly string[] = Object.keys(BUILTIN_EXEC_CLASS);

export const EXEC_HATCHES: readonly string[] = Object.entries(BUILTIN_EXEC_CLASS)
	.filter(([, c]) => c === "exec-hatch")
	.map(([n]) => n);

export const CAPABILITY_TOOLS: Readonly<Record<Capability, readonly string[]>> = {
	read: ["read"],
	write: ["write", "edit"],
	search: ["grep", "find"],
	list: ["ls"],
	index: [INDEX_TOOL],
	exec: EXEC_HATCHES,
};

export const UNIVERSAL_HATCHES: readonly string[] = EXEC_HATCHES;

export type HatchKind = "universal" | "write" | "index" | "extension" | "dispatcher" | "unclassified";

export interface Classification {
	tool: string;
	hatch: boolean;
	diagnosticOnly: boolean;
	kind: HatchKind | "not-hatch";
	capability?: Capability;
	reason: string;
}

export interface ClassifyContext {
	restricted: boolean;
	restrictedCapability?: Capability;
	knownExtensionTools?: Readonly<Record<string, readonly string[]>>;
}

export function findUnclassifiedBuiltins(
	builtinNames: readonly string[],
	classified: ReadonlySet<string> = new Set(BUILTIN_TOOLS),
): string[] {
	return builtinNames.filter((n) => !classified.has(n));
}

export function classifiedToolNames(knownExtensionTools: Readonly<Record<string, readonly string[]>> = {}): Set<string> {
	const names = new Set<string>(UNIVERSAL_HATCHES);
	for (const tools of Object.values(CAPABILITY_TOOLS)) for (const t of tools) names.add(t);
	for (const tools of Object.values(knownExtensionTools)) for (const t of tools) names.add(t);
	names.add(DISPATCHER_TOOL);
	return names;
}

export { globToRegExp, normalizePath };

export function classifyTool(tool: string, ctx: ClassifyContext): Classification {
	const base = { tool, diagnosticOnly: false };
	if (UNIVERSAL_HATCHES.includes(tool)) {
		return { ...base, hatch: ctx.restricted, kind: "universal", capability: "exec", reason: UNIVERSAL_REASONS[tool] ?? `${tool} is a universal escape hatch` };
	}
	if (WRITE_HATCHES.includes(tool)) {
		const hatch = ctx.restricted && (ctx.restrictedCapability === undefined || ctx.restrictedCapability === "write");
		return { ...base, hatch, kind: "write", capability: "write", reason: `${tool} is a write escape hatch` };
	}
	if (tool === INDEX_TOOL) {
		return {
			...base,
			hatch: ctx.restricted,
			kind: "index",
			capability: "index",
			reason: `${tool} is a write escape hatch: build/clean create and delete .ck`,
		};
	}
	if (tool === DISPATCHER_TOOL) {
		return {
			...base,
			hatch: false,
			kind: "dispatcher",
			reason: `${tool} is the dispatcher; the children it starts carry their own restrictions`,
		};
	}
	for (const cap of Object.keys(CAPABILITY_TOOLS) as Capability[]) {
		if (CAPABILITY_TOOLS[cap].includes(tool)) {
			return { ...base, hatch: false, kind: "not-hatch", capability: cap, reason: `${tool} is a built-in with no write or exec reach` };
		}
	}
	for (const [ext, tools] of Object.entries(ctx.knownExtensionTools ?? {})) {
		if (tools.includes(tool)) {
			return { ...base, hatch: false, kind: "extension", reason: `${tool} is classified via knownExtensionTools entry "${ext}"` };
		}
	}
	return {
		...base,
		hatch: ctx.restricted,
		diagnosticOnly: !ctx.restricted,
		kind: "unclassified",
		reason: ctx.restricted
			? `${tool} is unclassified and a restriction exists; treated as an escape hatch. Either remove the tool from the subagent, or classify it by listing it in knownExtensionTools`
			: `${tool} is unclassified; no restriction exists, diagnostic only`,
	};
}

export function findEscapeHatches(tools: readonly string[], ctx: ClassifyContext): Classification[] {
	return tools.map((t) => classifyTool(t, ctx)).filter((c) => c.hatch);
}
