import { DISPATCHER_TOOL } from "../shared/names.ts";
import { BUILTIN_TOOLS } from "./escape-hatches.ts";

export type Attribution =
	| { kind: "builtin" }
	| { kind: "dispatcher" }
	| { kind: "template" }
	| { kind: "cli"; binary?: string }
	| { kind: "unattributed" }
	| { kind: "extension"; key: string }
	| { kind: "shadowed-builtin"; key: string };

export function unattributedMessage(tool: string): string {
	return `tool "${tool}" is not attributable to a built-in, template, or known extension`;
}

export interface CrossListInput {
	tools: readonly string[];
	extensions: readonly string[];
	templateTools: readonly string[];
	cliTools?: readonly string[];
	knownExtensionTools?: Readonly<Record<string, readonly string[]>>;
}

export interface CrossListDiagnostic {
	tool: string;
	message: string;
}

export interface CrossListResult {
	errors: string[];
	diagnostics: CrossListDiagnostic[];
	attributions: Record<string, Attribution>;
}

export function unlistedExtensionMessage(tool: string, claimants: readonly string[]): string {
	const quoted = claimants.map((c) => `"${c}"`).join(", ");
	return claimants.length === 1
		? `"${tool}" is provided by extension ${quoted}, which is not in this agent's extensions: list`
		: `"${tool}" is provided by extensions ${quoted}, none of which is in this agent's extensions: list`;
}

export function checkCrossList(input: CrossListInput): CrossListResult {
	const known = input.knownExtensionTools ?? {};
	const listed = new Set(input.extensions.map((e) => e.trim()));
	const templates = new Set(input.templateTools);
	const cliTools = new Set(input.cliTools ?? []);
	const builtins = new Set(BUILTIN_TOOLS);
	const errors: string[] = [];
	const diagnostics: CrossListDiagnostic[] = [];
	const attributions: Record<string, Attribution> = {};
	const hasTemplate = templates.size > 0;
	const extensionsText = input.extensions.length > 0 ? input.extensions.join(", ") : "empty";

	for (const tool of new Set(input.tools)) {
		const claimants = Object.keys(known).filter((k) => known[k].includes(tool));
		const listedClaimants = claimants.filter((k) => listed.has(k.trim()));

		if (cliTools.has(tool)) {
			attributions[tool] = { kind: "cli" };
			continue;
		}
		if (templates.has(tool)) {
			attributions[tool] = { kind: "template" };
			for (const key of listedClaimants) {
				errors.push(
					`"${tool}" is template-backed (tools/${tool}.config.json) but knownExtensionTools key "${key}", listed in this agent's extensions: (${extensionsText}), also provides it; ` +
						`the child would fail at load because the runtime does not own "${tool}". Ways forward: remove "${key}" from extensions:, or delete tools/${tool}.config.json`,
				);
			}
			continue;
		}
		if (tool === DISPATCHER_TOOL) {
			if (claimants.length === 0) {
				attributions[tool] = { kind: "dispatcher" };
				continue;
			}
			attributions[tool] = { kind: "unattributed" };
			errors.push(
				`"${tool}" is the dispatcher's own tool, but knownExtensionTools key ${claimants.map((c) => `"${c}"`).join(", ")} also claims to provide it, so the tool could not be attributed. Ways forward: remove "${tool}" from that knownExtensionTools entry, or remove the extension`,
			);
			continue;
		}
		if (builtins.has(tool)) {
			attributions[tool] =
				listedClaimants.length > 0 ? { kind: "shadowed-builtin", key: listedClaimants[0] } : { kind: "builtin" };
			continue;
		}
		if (claimants.length > 0) {
			if (listedClaimants.length > 0) {
				attributions[tool] = { kind: "extension", key: listedClaimants[0] };
			} else {
				attributions[tool] = { kind: "unattributed" };
				errors.push(
					`${unlistedExtensionMessage(tool, claimants)} (extensions: ${extensionsText}). Ways forward: add the extension to extensions:, or remove "${tool}" from tools:`,
				);
			}
			continue;
		}
		attributions[tool] = { kind: "unattributed" };
		if (!hasTemplate) {
			diagnostics.push({ tool, message: unattributedMessage(tool) });
		}
	}
	return { errors, diagnostics, attributions };
}
