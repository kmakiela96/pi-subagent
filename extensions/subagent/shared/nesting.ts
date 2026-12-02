import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { leafReserveProblem, MAX_DEPTH_CEILING, MAX_TIMER_MS, NestingLimitsSchema } from "./config.ts";
import { NESTING_ENV, PARENT_PID_ENV, TAG_ENV } from "./env.ts";
import type { DeepReadonly } from "./types.ts";

export const NESTING_VERSION = 2;
export const MAX_NESTING_ENV_CHARS = 100_000;

const ProfileSchema = Type.Object(
	{
		tools: Type.Array(Type.String()),
		blockedSets: Type.Record(Type.String(), Type.Array(Type.String())),
		cliConfigs: Type.Record(Type.String(), Type.Unknown()),
		skills: Type.Array(Type.String()),
		extensions: Type.Array(Type.String()),
		model: Type.Union([Type.String(), Type.Null()]),
	},
	{ additionalProperties: false },
);

export const BudgetHandleSchema = Type.Object(
	{
		socketPath: Type.String({ minLength: 1, maxLength: 104 }),
		token: Type.String({ pattern: "^[0-9a-f]{32,128}$" }),
	},
	{ additionalProperties: false },
);

const NestingSchema = Type.Object(
	{
		version: Type.Literal(NESTING_VERSION),
		parentPid: Type.Integer({ minimum: 2 }),
		tag: Type.String({ minLength: 1 }),
		remainingDepth: Type.Integer({ minimum: 0, maximum: MAX_DEPTH_CEILING }),
		budget: Type.Union([BudgetHandleSchema, Type.Null()]),
		deadlineAt: Type.Number({ minimum: 0 }),
		toolIdleMs: Type.Integer({ minimum: 1, maximum: MAX_TIMER_MS }),
		containmentRoot: Type.String({ minLength: 1 }),
		restrictedByAllowlist: Type.Boolean(),
		trusted: Type.Boolean(),
		profile: ProfileSchema,
		limits: NestingLimitsSchema,
	},
	{ additionalProperties: false },
);

export type BudgetHandle = Static<typeof BudgetHandleSchema>;
export type NestingContext = DeepReadonly<Static<typeof NestingSchema>>;
export type RestrictionProfile = DeepReadonly<Static<typeof ProfileSchema>>;

export type NestingMode =
	| { readonly kind: "top-level" }
	| { readonly kind: "dispatcher"; readonly context: NestingContext }
	| { readonly kind: "leaf" }
	| { readonly kind: "rejected"; readonly problem: string };

export function encodeNestingContext(ctx: NestingContext): string {
	if (!Value.Check(NestingSchema, ctx)) throw new Error("refusing to encode an invalid nesting context");
	const text = JSON.stringify(ctx);
	if (text.length > MAX_NESTING_ENV_CHARS) {
		throw new Error(`nesting context is ${text.length} characters, above the ${MAX_NESTING_ENV_CHARS} limit for an environment variable`);
	}
	return text;
}

export type DecodeResult = { readonly ok: true; readonly context: NestingContext } | { readonly ok: false; readonly error: string };

export interface NestingBinding {
	readonly parentPid: number | undefined;
	readonly tag: string | undefined;
}

export function decodeNestingContext(raw: string, binding: NestingBinding): DecodeResult {
	if (raw.length > MAX_NESTING_ENV_CHARS) return { ok: false, error: "nesting context is too large" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { ok: false, error: "nesting context is not valid JSON" };
	}
	if (!Value.Check(NestingSchema, parsed)) {
		const first = [...Value.Errors(NestingSchema, parsed)][0];
		return { ok: false, error: `nesting context is malformed (${first?.instancePath || "(root)"}: ${first?.message ?? "invalid"})` };
	}
	if (parsed.parentPid !== binding.parentPid || parsed.tag !== binding.tag) {
		return { ok: false, error: "nesting context does not belong to this process (parent pid or tag mismatch)" };
	}
	if (parsed.remainingDepth > parsed.limits.maxDepth) {
		return { ok: false, error: "nesting context remaining depth exceeds its own maxDepth" };
	}
	const reserveProblem = leafReserveProblem(parsed.limits.maxLiveSessions, parsed.limits.leafReserve);
	if (reserveProblem) return { ok: false, error: `nesting context limits are invalid: ${reserveProblem}` };
	return { ok: true, context: parsed };
}

function parsePid(text: string | undefined): number | undefined {
	return text !== undefined && /^[0-9]+$/.test(text) ? Number(text) : undefined;
}

export function resolveNestingMode(env: NodeJS.ProcessEnv = process.env): NestingMode {
	const parentPidText = env[PARENT_PID_ENV];
	if (!parentPidText) return { kind: "top-level" };
	const raw = env[NESTING_ENV];
	if (raw === undefined || raw === "") return { kind: "leaf" };
	const decoded = decodeNestingContext(raw, { parentPid: parsePid(parentPidText), tag: env[TAG_ENV] });
	if (!decoded.ok) return { kind: "rejected", problem: decoded.error };
	if (decoded.context.remainingDepth <= 0) return { kind: "leaf" };
	return { kind: "dispatcher", context: decoded.context };
}

export function budgetHandleFromEnv(env: NodeJS.ProcessEnv = process.env): BudgetHandle | undefined {
	const raw = env[NESTING_ENV];
	const parentPid = parsePid(env[PARENT_PID_ENV]);
	if (!raw || parentPid === undefined) return undefined;
	const decoded = decodeNestingContext(raw, { parentPid, tag: env[TAG_ENV] });
	const budget = decoded.ok ? decoded.context.budget : null;
	return budget ? { socketPath: budget.socketPath, token: budget.token } : undefined;
}
