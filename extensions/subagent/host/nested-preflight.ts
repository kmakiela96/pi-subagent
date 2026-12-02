import type { AgentDefinition } from "../agents/discovery.ts";
import { type PrivilegeViolation, renderPrivilegeRefusal } from "../policy/privilege.ts";
import { effectiveModel } from "../run/effective-model.ts";
import { examineChild, type ChildExamination } from "../run/privilege-edge.ts";
import { resolveCwd } from "../run/resources.ts";
import { errorMessage } from "../shared/errors.ts";
import type { ResolvedConfig } from "../shared/config.ts";
import type { NestingContext, RestrictionProfile } from "../shared/nesting.ts";
import type { TaskRequest } from "../shared/types.ts";

export interface NestedPreflightInput {
	readonly nesting: NestingContext;
	readonly requests: readonly TaskRequest[];
	readonly resolved: ReadonlyMap<string, AgentDefinition>;
	readonly configFor: (agent: string) => ResolvedConfig;
	readonly cwd: string;
	readonly fallbackModel: string | undefined;
}

export type NestedPreflightResult =
	| { readonly kind: "ok"; readonly profiles: ReadonlyMap<TaskRequest, RestrictionProfile> }
	| { readonly kind: "refused"; readonly message: string };

interface Planned {
	readonly req: TaskRequest;
	readonly agent: AgentDefinition;
	readonly model: string | null;
	readonly key: string;
}

function cwdViolations(input: NestedPreflightInput, { req, agent }: Planned): readonly PrivilegeViolation[] {
	try {
		const cwd = resolveCwd(req.cwd, input.cwd, input.configFor(agent.name), { kind: "inherited", root: input.nesting.containmentRoot });
		return cwd.ok ? [] : [{ agent: agent.name, kind: "cwd", failure: cwd.failure }];
	} catch (e) {
		return [{ agent: agent.name, kind: "cwd", failure: { kind: "unresolvable", reason: errorMessage(e) } }];
	}
}

export function nestedPreflight(input: NestedPreflightInput): NestedPreflightResult {
	const planned = input.requests.flatMap((req): readonly Planned[] => {
		const agent = input.resolved.get(req.agent);
		if (!agent) return [];
		const model = effectiveModel({ request: req.model, agent: agent.model, fallback: input.fallbackModel });
		const key = JSON.stringify([agent.name, model]);
		return [{ req, agent, model, key }];
	});
	const examined = new Map<string, ChildExamination>();
	for (const { agent, model, key } of planned) {
		if (!examined.has(key)) examined.set(key, examineChild(agent, model, input.nesting.profile));
	}
	const violations = [...examined.values()].flatMap((e) => e.violations).concat(planned.flatMap((p) => cwdViolations(input, p)));
	if (violations.length > 0) return { kind: "refused", message: renderPrivilegeRefusal(violations) };
	const profiles = new Map(planned.flatMap(({ req, key }) => {
		const profile = examined.get(key)?.profile;
		return profile ? [[req, profile] as const] : [];
	}));
	return { kind: "ok", profiles };
}
