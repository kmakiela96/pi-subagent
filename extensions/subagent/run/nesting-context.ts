import type { Containment } from "../policy/containment.ts";
import { childDeadline, type DeadlineBounds } from "../policy/depth.ts";
import type { NestingLimits } from "../shared/config.ts";
import { type BudgetHandle, NESTING_VERSION, type NestingContext, type RestrictionProfile } from "../shared/nesting.ts";

export interface DispatchNesting {
	readonly receivedDepth: number;
	readonly limits: NestingLimits;
	readonly containmentRoot: string;
	readonly restrictedByAllowlist: boolean;
	readonly trusted: boolean;
	readonly budget: BudgetHandle | null;
	readonly containment: Containment;
	readonly parentProfile: RestrictionProfile | null;
}

export function buildChildContext(input: {
	readonly nesting: DispatchNesting;
	readonly effectiveDepth: number;
	readonly parentPid: number;
	readonly tag: string;
	readonly deadline: DeadlineBounds;
	readonly toolIdleMs: number;
	readonly viaAllowlist: boolean;
	readonly profile: RestrictionProfile;
	readonly budget: BudgetHandle | null;
}): NestingContext {
	const { nesting } = input;
	return {
		version: NESTING_VERSION,
		parentPid: input.parentPid,
		tag: input.tag,
		remainingDepth: input.effectiveDepth,
		budget: input.budget,
		deadlineAt: childDeadline(input.deadline),
		toolIdleMs: input.toolIdleMs,
		containmentRoot: nesting.containmentRoot,
		restrictedByAllowlist: nesting.restrictedByAllowlist || input.viaAllowlist,
		trusted: nesting.trusted,
		profile: input.profile,
		limits: nesting.limits,
	};
}
