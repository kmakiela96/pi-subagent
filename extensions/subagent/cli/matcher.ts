import { MAX_ARGS, type CliConfig, type CliSubcommand } from "./config.ts";

export { MAX_ARGS };
export const MAX_TOKEN_BYTES = 4096;

function render(v: unknown): string {
	if (typeof v === "string") return v;
	if (v === null) return "null";
	if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint" || typeof v === "undefined") return `${typeof v === "undefined" ? "undefined" : v}`;
	return `(${typeof v})`;
}

export type MatchResult = { ok: true; subcommand: string; argv: string[] } | { ok: false; token: string; reason: string };

function reject(token: string, reason: string): MatchResult {
	return { ok: false, token, reason };
}

function show(token: string): string {
	const text = token.length > 80 ? `${token.slice(0, 80)}...` : token;
	return JSON.stringify(text.replaceAll("\0", "\\0"));
}

function allowedSubcommands(config: Pick<CliConfig, "subcommands">): string {
	return Object.keys(config.subcommands)
		.sort()
		.map((s) => (s === "" ? "(no subcommand)" : s))
		.join(", ");
}

function allowedFlags(def: CliSubcommand): string {
	const flags = Object.keys(def.flags ?? {}).sort();
	return flags.length === 0 ? "no flags" : `flags ${flags.join(", ")}`;
}

function checkTokens(args: readonly unknown[]): MatchResult | undefined {
	if (args.length > MAX_ARGS) {
		return reject(render(args[MAX_ARGS]), `too many arguments: ${args.length} given, at most ${MAX_ARGS} allowed`);
	}
	for (const t of args) {
		if (typeof t !== "string") return reject(render(t), "every argument must be a string");
		if (t.includes("\0")) return reject(t, "argument contains a NUL character");
		if (Buffer.byteLength(t, "utf8") > MAX_TOKEN_BYTES) {
			return reject(t, `argument is longer than ${MAX_TOKEN_BYTES} bytes`);
		}
	}
	return undefined;
}

function selectSubcommand(config: Pick<CliConfig, "subcommands">, args: readonly string[]): { path: string; length: number } | undefined {
	let best: { path: string; length: number } | undefined;
	for (const p of Object.keys(config.subcommands)) {
		const parts = p === "" ? [] : p.split(" ");
		if (parts.length > args.length) continue;
		if (!parts.every((part, i) => args[i] === part)) continue;
		if (!best || parts.length > best.length) best = { path: p, length: parts.length };
	}
	return best;
}

function checkFlagValue(name: string, value: string, inline: boolean): MatchResult | undefined {
	if (inline && value === "") return reject(`${name}=`, `value for ${name} must not be empty`);
	if (value.startsWith("-")) return reject(inline ? `${name}=${value}` : value, `value for ${name} must not begin with "-"`);
	return undefined;
}

export function matchArgv(config: Pick<CliConfig, "subcommands">, args: readonly string[]): MatchResult {
	if (!Array.isArray(args)) return reject(render(args), "args must be an array of strings");
	const bad = checkTokens(args);
	if (bad) return bad;
	const sel = selectSubcommand(config, args);
	if (!sel) {
		const first = args.length > 0 ? args[0] : "(no arguments)";
		return reject(first, `no allowed subcommand matches; allowed subcommands: ${allowedSubcommands(config)}`);
	}
	const def = config.subcommands[sel.path];
	const label = sel.path === "" ? "(no subcommand)" : sel.path;
	const flags = def.flags ?? {};
	const pos = def.positionals ?? { min: 0, max: 0 };
	let positionals = 0;
	let optionsEnded = false;
	const rest = args.slice(sel.length);
	for (let i = 0; i < rest.length; i++) {
		const t = rest[i];
		if (!optionsEnded && t === "--") {
			if (def.endOfOptions !== true) {
				return reject(t, `"--" is not allowed for "${label}"; allowed: ${allowedFlags(def)}`);
			}
			optionsEnded = true;
			continue;
		}
		if (!optionsEnded && t.startsWith("-")) {
			const eq = t.indexOf("=");
			const name = eq === -1 ? t : t.slice(0, eq);
			if (!Object.hasOwn(flags, name)) {
				return reject(t, `unknown flag for "${label}"; allowed: ${allowedFlags(def)}`);
			}
			const kind = flags[name];
			if (eq !== -1) {
				if (kind !== "value") return reject(t, `flag ${name} takes no value; "=value" is only allowed for value flags`);
				const badValue = checkFlagValue(name, t.slice(eq + 1), true);
				if (badValue) return badValue;
				continue;
			}
			if (kind === "value") {
				const v = rest[i + 1];
				if (v === undefined) return reject(t, `flag ${name} requires a value`);
				const badValue = checkFlagValue(name, v, false);
				if (badValue) return badValue;
				i++;
			}
			continue;
		}
		positionals++;
		if (positionals > pos.max) {
			return reject(t, `too many positional arguments for "${label}"; allowed: ${pos.min === pos.max ? pos.min : `${pos.min}-${pos.max}`}`);
		}
	}
	if (positionals < pos.min) {
		return reject("(end of arguments)", `too few positional arguments for "${label}": ${positionals} given, at least ${pos.min} required`);
	}
	return { ok: true, subcommand: sel.path, argv: [...args] };
}

export function describeMatchFailure(result: Extract<MatchResult, { ok: false }>): string {
	return `argument ${show(result.token)} rejected: ${result.reason}`;
}
