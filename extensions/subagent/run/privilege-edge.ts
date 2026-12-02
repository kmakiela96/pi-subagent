import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentDefinition } from "../agents/discovery.ts";
import { checkPrivilege, type PrivilegeViolation, type ResolvedBinaries, renderPrivilegeRefusal } from "../policy/privilege.ts";
import { errorMessage } from "../shared/errors.ts";
import type { RestrictionProfile } from "../shared/nesting.ts";
import { snapshotProfile } from "./nesting-profile.ts";

function declaredBinary(raw: unknown): string | null {
	return typeof raw === "object" && raw !== null && "binary" in raw && typeof raw.binary === "string" ? raw.binary : null;
}

function resolveBinary(raw: unknown): string | null {
	const declared = declaredBinary(raw);
	if (declared === null || !path.isAbsolute(declared)) return null;
	try {
		return fs.realpathSync(declared);
	} catch {
		return null;
	}
}

export function resolveCliBinaries(profile: RestrictionProfile): ResolvedBinaries {
	return new Map(Object.entries(profile.cliConfigs).map(([tool, raw]) => [tool, resolveBinary(raw)]));
}

export function assessPrivilege(agent: string, parent: RestrictionProfile | null, child: RestrictionProfile): readonly PrivilegeViolation[] {
	return checkPrivilege({
		agent,
		parent,
		child,
		parentBinaries: parent ? resolveCliBinaries(parent) : new Map(),
		childBinaries: resolveCliBinaries(child),
	});
}

export interface ChildExamination {
	readonly profile: RestrictionProfile | null;
	readonly violations: readonly PrivilegeViolation[];
}

export function examineChild(agent: AgentDefinition, model: string | null, parent: RestrictionProfile | null): ChildExamination {
	try {
		const profile = snapshotProfile(agent, model);
		return { profile, violations: assessPrivilege(agent.name, parent, profile) };
	} catch (e) {
		return { profile: null, violations: [{ agent: agent.name, kind: "profile-unusable", what: "child-unreadable", reason: errorMessage(e) }] };
	}
}

export type SpawnConfirmation =
	| { readonly kind: "confirmed"; readonly profile: RestrictionProfile }
	| { readonly kind: "refused"; readonly message: string };

export function confirmChildProfile(input: {
	readonly agent: AgentDefinition;
	readonly model: string | null;
	readonly parent: RestrictionProfile | null;
	readonly checked: RestrictionProfile | undefined;
}): SpawnConfirmation {
	const { agent, checked } = input;
	const refused = (violations: readonly PrivilegeViolation[]): SpawnConfirmation => ({ kind: "refused", message: renderPrivilegeRefusal(violations) });
	const now = examineChild(agent, input.model, input.parent);
	if (now.violations.length > 0) return refused(now.violations);
	if (checked === undefined) return refused([{ agent: agent.name, kind: "profile-unusable", what: "child-unchecked", reason: null }]);
	if (now.profile === null || !isDeepStrictEqual(now.profile, checked)) {
		return refused([{ agent: agent.name, kind: "profile-unusable", what: "child-changed", reason: null }]);
	}
	return { kind: "confirmed", profile: checked };
}
