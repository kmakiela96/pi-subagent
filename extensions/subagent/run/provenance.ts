import type { Attribution } from "../policy/cross-list.ts";

export interface PinEntry {
	package: string;
	pins: Readonly<Record<string, string>>;
	scrub: readonly string[];
	toolsUnderPin: readonly string[];
}

export const PIN_TABLE: readonly PinEntry[] = [
	{
		package: "@ff-labs/pi-fff",
		pins: { PI_FFF_MODE: "override" },
		scrub: ["PI_FFF_MULTIGREP"],
		toolsUnderPin: ["grep", "find"],
	},
];

export type PackageIdentity = { kind: "package"; name: string } | { kind: "unknown" };

export interface ExtensionIdentity {
	entry: string;
	path: string;
	package: PackageIdentity;
}

export type ToolProvenance =
	| { kind: "builtin" }
	| { kind: "dispatcher" }
	| { kind: "template" }
	| { kind: "cli"; binary?: string }
	| { kind: "unattributed" }
	| { kind: "indeterminate" }
	| { kind: "extension"; key: string; pinned: boolean }
	| { kind: "shadowed-builtin"; key: string };

export function cliBinaries(map: Readonly<Record<string, ToolProvenance>>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [tool, p] of Object.entries(map)) if (p.kind === "cli" && p.binary) out[tool] = p.binary;
	return out;
}

export function serializeToolProvenance(map: Readonly<Record<string, ToolProvenance>>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [tool, p] of Object.entries(map)) {
		switch (p.kind) {
			case "extension":
				out[tool] = p.pinned ? `extension:${p.key} (pinned)` : `extension:${p.key}`;
				break;
			case "shadowed-builtin":
				out[tool] = `shadowed-builtin:${p.key}`;
				break;
			default:
				out[tool] = p.kind;
		}
	}
	return out;
}

export function pinVariableNames(): string[] {
	return [...new Set(PIN_TABLE.flatMap((p) => [...Object.keys(p.pins), ...p.scrub]))];
}

function pinEntryOf(id: ExtensionIdentity): PinEntry | undefined {
	const pkg = id.package;
	if (pkg.kind !== "package") return undefined;
	return PIN_TABLE.find((p) => p.package === pkg.name);
}

export function pinsFor(identities: readonly ExtensionIdentity[]): Record<string, string> {
	const out: Record<string, string> = {};
	for (const id of identities) {
		const entry = pinEntryOf(id);
		if (entry) Object.assign(out, entry.pins);
	}
	return out;
}

export interface Provenance {
	toolProvenance: Record<string, ToolProvenance>;
	envPins: Record<string, string>;
	notes: string[];
}

export interface ProvenanceInput {
	attributions: Readonly<Record<string, Attribution>>;
	extensions: readonly string[];
	knownExtensionTools?: Readonly<Record<string, readonly string[]>>;
	identities: readonly ExtensionIdentity[];
}

function fromAttribution(a: Attribution): ToolProvenance {
	return a.kind === "extension" ? { kind: "extension", key: a.key, pinned: false } : a;
}

export function computeProvenance(input: ProvenanceInput): Provenance {
	const toolProvenance: Record<string, ToolProvenance> = {};
	for (const [tool, a] of Object.entries(input.attributions)) toolProvenance[tool] = fromAttribution(a);
	const notes: string[] = [];
	const known = input.knownExtensionTools ?? {};
	const envPins = pinsFor(input.identities);
	const pinnable = new Set(PIN_TABLE.flatMap((p) => p.toolsUnderPin));

	const pinnedKeys = new Set<string>();
	for (const id of input.identities) {
		const key = id.entry.trim();
		if (id.package.kind === "unknown") {
			const affected = Object.keys(toolProvenance).filter((t) => pinnable.has(t) && toolProvenance[t].kind !== "template");
			for (const t of affected) toolProvenance[t] = { kind: "indeterminate" };
			notes.push(`extension "${key}": its package identity could not be determined (unreadable package.json), so environment pinning was not applied and grep/find provenance is indeterminate`);
			pinnedKeys.add(key);
			continue;
		}
		const pin = pinEntryOf(id);
		if (!pin) continue;
		pinnedKeys.add(key);
		for (const tool of Object.keys(toolProvenance)) {
			if (toolProvenance[tool].kind === "template") continue;
			if (pin.toolsUnderPin.includes(tool)) toolProvenance[tool] = { kind: "extension", key, pinned: true };
		}
	}

	for (const tool of Object.keys(toolProvenance)) {
		const p = toolProvenance[tool];
		if (p.kind === "extension" && !p.pinned && pinnedKeys.has(p.key)) toolProvenance[tool] = { ...p, pinned: true };
	}

	for (const raw of input.extensions) {
		const key = raw.trim();
		if (pinnedKeys.has(key)) continue;
		const claimed = known[key];
		if (claimed === undefined) {
			const affected = Object.keys(toolProvenance).filter((t) => toolProvenance[t].kind === "builtin" || toolProvenance[t].kind === "unattributed");
			for (const t of affected) toolProvenance[t] = { kind: "indeterminate" };
			notes.push(
				`extension "${key}" has no knownExtensionTools entry and no environment pin; the tools it may provide or shadow are reported as indeterminate`,
			);
			continue;
		}
		const shadowed = Object.keys(toolProvenance).filter((t) => {
			const p = toolProvenance[t];
			return p.kind === "shadowed-builtin" && p.key === key;
		});
		for (const t of shadowed) toolProvenance[t] = { kind: "indeterminate" };
		if (shadowed.length > 0) {
			notes.push(
				`extension "${key}" shadows built-in tool(s) ${shadowed.join(", ")} but has no environment pin; their provenance is indeterminate`,
			);
		}
	}
	return { toolProvenance, envPins, notes };
}
