import { Value } from "typebox/value";
import { type CliConfig, type CliLimits, cliConfigSchema, effectiveLimits } from "../cli/config.ts";
import { DISPATCHER_TOOL } from "../shared/names.ts";
import type { RestrictionProfile } from "../shared/nesting.ts";
import { type CwdFailure, renderCwdFailure } from "./containment.ts";

type Side = "parent" | "child";
export type CliLimitKey = keyof CliLimits;
export type ProfileProblem = "parent-missing" | "child-unreadable" | "child-unchecked" | "child-changed";
export type CliFlagReason = "not-allowed" | "type-differs";
export type NameDimension = "skills" | "extensions";

interface Base {
	readonly agent: string;
}

export type PrivilegeViolation =
	| (Base & { readonly kind: "profile-unusable"; readonly what: ProfileProblem; readonly reason: string | null })
	| (Base & { readonly kind: "tool-not-held"; readonly tool: string })
	| (Base & { readonly kind: "blocked-pattern-missing"; readonly tool: string; readonly pattern: string })
	| (Base & { readonly kind: "cli-restriction-mismatch"; readonly tool: string; readonly side: Side })
	| (Base & { readonly kind: "cli-config-unusable"; readonly tool: string; readonly side: Side })
	| (Base & { readonly kind: "cli-binary-unresolved"; readonly tool: string; readonly side: Side })
	| (Base & { readonly kind: "cli-binary"; readonly tool: string; readonly parent: string; readonly child: string })
	| (Base & { readonly kind: "cli-subcommand"; readonly tool: string; readonly subcommand: string })
	| (Base & { readonly kind: "cli-flag"; readonly tool: string; readonly subcommand: string; readonly flag: string; readonly reason: CliFlagReason })
	| (Base & { readonly kind: "cli-positionals"; readonly tool: string; readonly subcommand: string; readonly parent: string; readonly child: string })
	| (Base & { readonly kind: "cli-end-of-options"; readonly tool: string; readonly subcommand: string })
	| (Base & { readonly kind: "cli-limit"; readonly tool: string; readonly limit: CliLimitKey; readonly parent: number; readonly child: number })
	| (Base & { readonly kind: "name-not-held"; readonly dimension: NameDimension; readonly name: string })
	| (Base & { readonly kind: "model"; readonly parent: string | null; readonly child: string | null })
	| (Base & { readonly kind: "cwd"; readonly failure: CwdFailure });

export type ResolvedBinaries = ReadonlyMap<string, string | null>;

export interface PrivilegeInput {
	readonly agent: string;
	readonly parent: RestrictionProfile | null;
	readonly child: RestrictionProfile;
	readonly parentBinaries: ResolvedBinaries;
	readonly childBinaries: ResolvedBinaries;
}

const CLI_LIMIT_KEYS: readonly CliLimitKey[] = ["timeoutMs", "maxOutputBytes", "killGraceMs", "timeoutSlackMs"];

const quote = (s: string): string => JSON.stringify(s);
const sub = (s: string): string => (s === "" ? "(no subcommand)" : quote(s));
const modelText = (m: string | null): string => (m === null ? "none (the session default)" : quote(m));
const own = <T>(record: Readonly<Record<string, T>>, key: string): T | undefined => (Object.hasOwn(record, key) ? record[key] : undefined);

function assertNever(x: never): never {
	throw new Error(`unhandled privilege violation: ${JSON.stringify(x)}`);
}

function profileProblemText(v: Extract<PrivilegeViolation, { kind: "profile-unusable" }>): string {
	switch (v.what) {
		case "parent-missing":
			return "the dispatching agent's restriction profile (missing)";
		case "child-unreadable":
			return `the child's own restrictions (${v.reason ?? "unreadable"})`;
		case "child-unchecked":
			return "the child's restriction profile (it was never checked before the spawn)";
		case "child-changed":
			return "the child's restrictions (they changed after the dispatch was checked)";
		default:
			return assertNever(v.what);
	}
}

export function renderPrivilegeViolation(v: PrivilegeViolation): string {
	const who = `agent ${quote(v.agent)}`;
	switch (v.kind) {
		case "profile-unusable":
			return `${who}: dimension profile: ${profileProblemText(v)} cannot be compared with the dispatching agent's, so the dispatch is refused`;
		case "tool-not-held":
			return `${who}: dimension tools: ${quote(v.tool)} is not held by the dispatching agent; a nested child may only hold tools its dispatcher holds. Ways forward: remove ${quote(v.tool)} from the child's tools`;
		case "blocked-pattern-missing":
			return `${who}: dimension restricted writes: tool ${quote(v.tool)} must also block ${quote(v.pattern)}, which the dispatching agent blocks (blocked sets are compared string for string; an equivalent pattern written differently does not count). Ways forward: add that exact pattern to the child's blockedPaths`;
		case "cli-restriction-mismatch":
			return v.side === "child"
				? `${who}: dimension CLI tools: tool ${quote(v.tool)} is restricted by a CLI configuration for the dispatching agent but not for the child`
				: `${who}: dimension CLI tools: tool ${quote(v.tool)} has a CLI configuration for the child but the dispatching agent holds no CLI configuration for it`;
		case "cli-config-unusable":
			return `${v.side === "child" ? who : `${who} (dispatching agent's side)`}: dimension CLI tools: the ${v.side}'s configuration for ${quote(v.tool)} is not a valid CLI grammar, so it cannot be compared`;
		case "cli-binary-unresolved":
			return `${who}: dimension CLI tools: the ${v.side}'s binary for ${quote(v.tool)} is not an absolute path to an existing file, so it cannot be compared`;
		case "cli-binary":
			return `${who}: dimension CLI tools: tool ${quote(v.tool)} runs ${quote(v.child)} but the dispatching agent's runs ${quote(v.parent)} (resolved binary paths must be identical)`;
		case "cli-subcommand":
			return `${who}: dimension CLI tools: tool ${quote(v.tool)} allows subcommand ${sub(v.subcommand)}, which the dispatching agent does not allow (subcommand paths are compared literally)`;
		case "cli-flag":
			return v.reason === "not-allowed"
				? `${who}: dimension CLI tools: tool ${quote(v.tool)} subcommand ${sub(v.subcommand)} allows flag ${quote(v.flag)}, which the dispatching agent does not allow there`
				: `${who}: dimension CLI tools: tool ${quote(v.tool)} subcommand ${sub(v.subcommand)} declares flag ${quote(v.flag)} with a different type than the dispatching agent's`;
		case "cli-positionals":
			return `${who}: dimension CLI tools: tool ${quote(v.tool)} subcommand ${sub(v.subcommand)} allows positionals ${v.child}, wider than the dispatching agent's ${v.parent}`;
		case "cli-end-of-options":
			return `${who}: dimension CLI tools: tool ${quote(v.tool)} subcommand ${sub(v.subcommand)} accepts "--", which the dispatching agent does not`;
		case "cli-limit":
			return `${who}: dimension CLI tools: tool ${quote(v.tool)} ${v.limit} is ${v.child}, looser than the dispatching agent's ${v.parent}`;
		case "name-not-held":
			return `${who}: dimension ${v.dimension}: ${quote(v.name)} is not in the dispatching agent's ${v.dimension}; a nested child may only use ${v.dimension} its dispatcher has`;
		case "model":
			return `${who}: dimension model: the child would use ${modelText(v.child)} but the dispatching agent uses ${modelText(v.parent)}; a nested child must use the same model (no per-task override unless it equals the dispatching agent's)`;
		case "cwd":
			return `${who}: dimension cwd containment: ${renderCwdFailure(v.failure)}`;
		default:
			return assertNever(v);
	}
}

function parseCli(raw: unknown): CliConfig | undefined {
	if (!Value.Check(cliConfigSchema, raw)) return undefined;
	const inverted = Object.values(raw.subcommands).some((s) => s.positionals !== undefined && s.positionals.min > s.positionals.max);
	return inverted ? undefined : raw;
}

function positionalsText(p: { min: number; max: number }): string {
	return p.min === p.max ? `${p.min}` : `${p.min}-${p.max}`;
}

function binaryViolations(agent: string, tool: string, parent: string | null, child: string | null): readonly PrivilegeViolation[] {
	const unresolved: readonly PrivilegeViolation[] = [
		...(parent === null ? [{ agent, kind: "cli-binary-unresolved", tool, side: "parent" } as const] : []),
		...(child === null ? [{ agent, kind: "cli-binary-unresolved", tool, side: "child" } as const] : []),
	];
	if (parent === null || child === null) return unresolved;
	return parent === child ? [] : [{ agent, kind: "cli-binary", tool, parent, child }];
}

function subcommandViolations(agent: string, tool: string, subcommand: string, parentDef: CliConfig["subcommands"][string] | undefined, def: CliConfig["subcommands"][string]): readonly PrivilegeViolation[] {
	if (!parentDef) return [{ agent, kind: "cli-subcommand", tool, subcommand }];
	const parentFlags = parentDef.flags ?? {};
	const flags = Object.entries(def.flags ?? {}).flatMap(([flag, type]): readonly PrivilegeViolation[] => {
		const allowed = own(parentFlags, flag);
		if (allowed === undefined) return [{ agent, kind: "cli-flag", tool, subcommand, flag, reason: "not-allowed" }];
		return allowed === type ? [] : [{ agent, kind: "cli-flag", tool, subcommand, flag, reason: "type-differs" }];
	});
	const childPos = def.positionals ?? { min: 0, max: 0 };
	const parentPos = parentDef.positionals ?? { min: 0, max: 0 };
	const positionals: readonly PrivilegeViolation[] =
		childPos.min < parentPos.min || childPos.max > parentPos.max
			? [{ agent, kind: "cli-positionals", tool, subcommand, parent: positionalsText(parentPos), child: positionalsText(childPos) }]
			: [];
	const endOfOptions: readonly PrivilegeViolation[] = def.endOfOptions === true && parentDef.endOfOptions !== true ? [{ agent, kind: "cli-end-of-options", tool, subcommand }] : [];
	return [...flags, ...positionals, ...endOfOptions];
}

function limitViolations(agent: string, tool: string, parent: CliConfig, child: CliConfig): readonly PrivilegeViolation[] {
	const parentLimits = effectiveLimits(parent);
	const childLimits = effectiveLimits(child);
	return CLI_LIMIT_KEYS.flatMap((limit): readonly PrivilegeViolation[] =>
		childLimits[limit] > parentLimits[limit] ? [{ agent, kind: "cli-limit", tool, limit, parent: parentLimits[limit], child: childLimits[limit] }] : [],
	);
}

function cliViolations(input: PrivilegeInput, parent: RestrictionProfile, tool: string): readonly PrivilegeViolation[] {
	const { agent } = input;
	const parentRaw = own(parent.cliConfigs, tool);
	const childRaw = own(input.child.cliConfigs, tool);
	if (parentRaw === undefined && childRaw === undefined) return [];
	if (childRaw === undefined) return [{ agent, kind: "cli-restriction-mismatch", tool, side: "child" }];
	if (parentRaw === undefined) return [{ agent, kind: "cli-restriction-mismatch", tool, side: "parent" }];
	const parentCli = parseCli(parentRaw);
	const childCli = parseCli(childRaw);
	const unusable: readonly PrivilegeViolation[] = [
		...(parentCli ? [] : [{ agent, kind: "cli-config-unusable", tool, side: "parent" } as const]),
		...(childCli ? [] : [{ agent, kind: "cli-config-unusable", tool, side: "child" } as const]),
	];
	if (!parentCli || !childCli) return unusable;
	return [
		...binaryViolations(agent, tool, input.parentBinaries.get(tool) ?? null, input.childBinaries.get(tool) ?? null),
		...Object.entries(childCli.subcommands).flatMap(([subcommand, def]) => subcommandViolations(agent, tool, subcommand, own(parentCli.subcommands, subcommand), def)),
		...limitViolations(agent, tool, parentCli, childCli),
	];
}

function blockedViolations(agent: string, parent: RestrictionProfile, child: RestrictionProfile, tool: string): readonly PrivilegeViolation[] {
	const childBlocked = new Set(own(child.blockedSets, tool) ?? []);
	return (own(parent.blockedSets, tool) ?? []).filter((pattern) => !childBlocked.has(pattern)).map((pattern) => ({ agent, kind: "blocked-pattern-missing", tool, pattern }) as const);
}

function toolViolations(agent: string, parent: RestrictionProfile, held: readonly string[]): readonly PrivilegeViolation[] {
	const parentTools = new Set(parent.tools);
	return held.filter((tool) => !parentTools.has(tool)).map((tool) => ({ agent, kind: "tool-not-held", tool }) as const);
}

function nameViolations(agent: string, dimension: NameDimension, mine: readonly string[], theirs: readonly string[]): readonly PrivilegeViolation[] {
	const allowed = new Set(theirs);
	return mine.filter((name) => !allowed.has(name)).map((name) => ({ agent, kind: "name-not-held", dimension, name }) as const);
}

function modelViolations(agent: string, parent: RestrictionProfile, child: RestrictionProfile): readonly PrivilegeViolation[] {
	return child.model === parent.model ? [] : [{ agent, kind: "model", parent: parent.model, child: child.model }];
}

export function checkPrivilege(input: PrivilegeInput): readonly PrivilegeViolation[] {
	const { agent, parent, child } = input;
	if (!parent) return [{ agent, kind: "profile-unusable", what: "parent-missing", reason: null }];
	const held = child.tools.filter((t) => t !== DISPATCHER_TOOL);
	return [
		...toolViolations(agent, parent, held),
		...held.flatMap((tool) => [...blockedViolations(agent, parent, child, tool), ...cliViolations(input, parent, tool)]),
		...nameViolations(agent, "skills", child.skills, parent.skills),
		...nameViolations(agent, "extensions", child.extensions, parent.extensions),
		...modelViolations(agent, parent, child),
	];
}

export function renderPrivilegeRefusal(violations: readonly PrivilegeViolation[]): string {
	return (
		`subagent: refusing the whole dispatch before spawning anything; ${violations.length} privilege violation(s) ` +
		`(a nested dispatch may never exceed the agent that dispatches it):\n${violations.map((v) => `- ${renderPrivilegeViolation(v)}`).join("\n")}`
	);
}
