import * as fs from "node:fs";
import * as path from "node:path";
import { Type, type Static } from "typebox";
import { BUILTIN_TOOLS } from "../policy/escape-hatches.ts";
import { errorMessage } from "../shared/errors.ts";
import { DISPATCHER_TOOL } from "../shared/names.ts";
import { CLI_SUFFIX, CLI_TEMPLATE_NAME, cliToolNameFromFile, validateConfigObject } from "../tool-templates/registry.ts";

export { CLI_SUFFIX, CLI_TEMPLATE_NAME, cliToolNameFromFile };

export const CLI_PROMPT_MAX_CHARS = 2000;
export const MAX_POSITIONALS = 32;
export const MAX_SUBCOMMAND_DEPTH = 3;
export const FLAG_OCCURRENCE_SIZING = 32;
export const MAX_ARGS = MAX_SUBCOMMAND_DEPTH + 2 * FLAG_OCCURRENCE_SIZING + MAX_POSITIONALS + 1;

export const CLI_DEFAULTS = {
	timeoutMs: 60_000,
	maxOutputBytes: 65_536,
	killGraceMs: 5_000,
	timeoutSlackMs: 5_000,
} as const;

export const CLI_BOUNDS = {
	timeoutMs: { min: 1, max: 300_000 },
	maxOutputBytes: { min: 1, max: 1_048_576 },
	killGraceMs: { min: 1_000, max: 30_000 },
	timeoutSlackMs: { min: 1_000, max: 60_000 },
} as const;

export const INTERPRETER_DENYLIST: readonly string[] = [
	"sh",
	"bash",
	"zsh",
	"dash",
	"fish",
	"ksh",
	"csh",
	"tcsh",
	"env",
	"node",
	"nodejs",
	"busybox",
	"bun",
	"deno",
	"tclsh",
	"expect",
	"wish",
	"ruby",
	"perl",
	"php",
	"lua",
	"osascript",
	"powershell",
	"pwsh",
	"cmd",
];

const SUBCOMMAND_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const FLAG_NAME = /^-{1,2}[A-Za-z0-9][A-Za-z0-9_-]*$/;

const FlagType = Type.Union([Type.Literal("boolean"), Type.Literal("value")]);

const SubcommandSchema = Type.Object(
	{
		flags: Type.Optional(Type.Record(Type.String(), FlagType)),
		positionals: Type.Optional(
			Type.Object(
				{
					min: Type.Integer({ minimum: 0, maximum: MAX_POSITIONALS }),
					max: Type.Integer({ minimum: 0, maximum: MAX_POSITIONALS }),
				},
				{ additionalProperties: false },
			),
		),
		endOfOptions: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);

const limitField = (b: { min: number; max: number }) => Type.Optional(Type.Integer({ minimum: b.min, maximum: b.max }));

export const cliConfigSchema = Type.Object(
	{
		binary: Type.String({ minLength: 1 }),
		description: Type.Optional(Type.String()),
		timeoutMs: limitField(CLI_BOUNDS.timeoutMs),
		maxOutputBytes: limitField(CLI_BOUNDS.maxOutputBytes),
		killGraceMs: limitField(CLI_BOUNDS.killGraceMs),
		timeoutSlackMs: limitField(CLI_BOUNDS.timeoutSlackMs),
		subcommands: Type.Record(Type.String(), SubcommandSchema),
	},
	{ additionalProperties: false },
);

export type CliConfig = Static<typeof cliConfigSchema>;
export type CliSubcommand = Static<typeof SubcommandSchema>;

export interface CliLimits {
	timeoutMs: number;
	maxOutputBytes: number;
	killGraceMs: number;
	timeoutSlackMs: number;
}

export function effectiveLimits(config: Pick<CliConfig, "timeoutMs" | "maxOutputBytes" | "killGraceMs" | "timeoutSlackMs">): CliLimits {
	return {
		timeoutMs: config.timeoutMs ?? CLI_DEFAULTS.timeoutMs,
		maxOutputBytes: config.maxOutputBytes ?? CLI_DEFAULTS.maxOutputBytes,
		killGraceMs: config.killGraceMs ?? CLI_DEFAULTS.killGraceMs,
		timeoutSlackMs: config.timeoutSlackMs ?? CLI_DEFAULTS.timeoutSlackMs,
	};
}

function describeFound(v: unknown): string {
	return JSON.stringify(v) ?? String(v);
}

function fieldError(file: string, field: string, expected: string, found: unknown, note?: string): string {
	return `${file}: field "${field}": expected ${expected}; found ${describeFound(found)}${note ? ` (${note})` : ""}`;
}

export function checkGrammarBounds(file: string, config: CliConfig): string[] {
	const errors: string[] = [];
	const paths = Object.keys(config.subcommands);
	if (paths.length === 0) {
		errors.push(fieldError(file, "subcommands", "at least one declared subcommand (an empty map is an unbounded grammar)", {}));
	}
	for (const sub of paths) {
		if (sub !== "" && !sub.split(" ").every((t) => SUBCOMMAND_TOKEN.test(t))) {
			errors.push(
				fieldError(
					file,
					`subcommands.${sub}`,
					"a space-separated path of plain tokens (letters, digits, '_', '.', '-'; no wildcard, glob or regex characters)",
					sub,
				),
			);
		}
		if (sub !== "" && sub.split(" ").length > MAX_SUBCOMMAND_DEPTH) {
			errors.push(
				fieldError(file, `subcommands.${sub}`, `a subcommand path of at most ${MAX_SUBCOMMAND_DEPTH} tokens`, `${sub.split(" ").length} tokens`),
			);
		}
		const def = config.subcommands[sub];
		for (const flag of Object.keys(def.flags ?? {})) {
			if (!FLAG_NAME.test(flag)) {
				errors.push(
					fieldError(file, `subcommands.${sub}.flags.${flag}`, "a plain flag name such as --name or -n (no wildcard, glob or regex characters)", flag),
				);
			}
		}
		const pos = def.positionals;
		if (pos && pos.min > pos.max) {
			errors.push(fieldError(file, `subcommands.${sub}.positionals`, "min not greater than max", pos));
		}
	}
	return errors;
}

export function checkTimeoutMargin(file: string, limits: CliLimits, toolIdleMs: number): string | undefined {
	const total = limits.timeoutMs + limits.killGraceMs + limits.timeoutSlackMs;
	if (total < toolIdleMs) return undefined;
	return (
		`${file}: field "timeoutMs": expected timeoutMs + killGraceMs + timeoutSlackMs strictly less than the agent's effective toolIdleMs (${toolIdleMs} ms); ` +
		`found ${limits.timeoutMs} + ${limits.killGraceMs} + ${limits.timeoutSlackMs} = ${total} ms. Lower the CLI limits or raise toolIdleMs`
	);
}

export function interpreterKey(realBinary: string): string {
	let base = path.basename(realBinary).toLowerCase();
	if (base.endsWith(".exe")) base = base.slice(0, -4);
	return base.replace(/[0-9.-]+$/, "");
}

export function isInterpreterBinary(realBinary: string): boolean {
	const key = interpreterKey(realBinary);
	return key.startsWith("python") || INTERPRETER_DENYLIST.includes(key);
}

export interface BinaryCheck {
	errors: string[];
	realpath?: string;
}

export function checkBinary(file: string, binary: string): BinaryCheck {
	if (!path.isAbsolute(binary)) {
		return { errors: [fieldError(file, "binary", "an absolute path", binary)] };
	}
	let real: string;
	try {
		real = fs.realpathSync(binary);
	} catch (e) {
		return { errors: [fieldError(file, "binary", "an existing file", binary, errorMessage(e))] };
	}
	let st: fs.Stats;
	try {
		st = fs.statSync(real);
	} catch (e) {
		return { errors: [fieldError(file, "binary", "an existing file", binary, errorMessage(e))] };
	}
	if (!st.isFile()) return { errors: [fieldError(file, "binary", "a regular file", `${real} (not a regular file)`)] };
	try {
		fs.accessSync(real, fs.constants.X_OK);
	} catch {
		return { errors: [fieldError(file, "binary", "a file executable by the current user", `${real} (not executable)`)] };
	}
	if (isInterpreterBinary(real)) {
		return {
			errors: [
				fieldError(
					file,
					"binary",
					"a program that is not a shell or general-purpose interpreter",
					`${real} (basename "${path.basename(real)}" is on the interpreter denylist)`,
				),
			],
		};
	}
	return { errors: [], realpath: real };
}

export interface CliNameContext {
	agentTools: readonly string[];
	templateNames: readonly string[];
	knownExtensionTools?: Readonly<Record<string, readonly string[]>>;
}

export function checkCliToolName(file: string, tool: string, ctx: CliNameContext): string[] {
	const errors: string[] = [];
	if (!ctx.agentTools.includes(tool)) {
		errors.push(
			fieldError(file, "tool name", `a name listed in tools: (${ctx.agentTools.join(", ") || "empty"})`, tool) +
				`. Ways forward: add "${tool}" to tools:, or delete the config file`,
		);
	}
	const lower = tool.toLowerCase();
	const reserved: Array<[string, readonly string[]]> = [
		["a pi built-in", BUILTIN_TOOLS],
		["a template name", [...ctx.templateNames, CLI_TEMPLATE_NAME]],
		["a reserved extension tool", [DISPATCHER_TOOL, "scaffold_agent"]],
		["a knownExtensionTools name", Object.values(ctx.knownExtensionTools ?? {}).flat()],
	];
	for (const [what, names] of reserved) {
		if (names.some((n) => n.toLowerCase() === lower)) {
			errors.push(fieldError(file, "tool name", `a name that is not ${what}`, tool));
		}
	}
	return errors;
}

export interface CliPromptContribution {
	description: string;
	promptSnippet: string;
	promptGuidelines: string[];
	length: number;
}

function subcommandLine(sub: string, def: CliSubcommand): string {
	const flags = Object.keys(def.flags ?? {})
		.sort()
		.map((f) => (def.flags?.[f] === "value" ? `${f} <value>` : f));
	const pos = def.positionals ?? { min: 0, max: 0 };
	const shown = sub === "" ? "(no subcommand)" : sub;
	const parts = [shown];
	if (flags.length) parts.push(`flags: ${flags.join(" ")}`);
	parts.push(pos.min === pos.max ? `positionals: ${pos.min}` : `positionals: ${pos.min}-${pos.max}`);
	if (def.endOfOptions === true) parts.push("accepts --");
	return parts.join("; ");
}

export function buildPromptContribution(tool: string, config: CliConfig): CliPromptContribution {
	const subs = Object.keys(config.subcommands).sort();
	const lines = subs.map((s) => subcommandLine(s, config.subcommands[s]));
	const extra = config.description?.trim() ? `${config.description.trim()} ` : "";
	const description =
		`${extra}Runs the pinned program "${path.basename(config.binary)}" with no shell. Pass args as an array of strings; each is passed as a literal argument. Returns combined stdout and stderr once the program ends, followed by a final exit code and signal line; output over the cap is cut and the call is killed on timeout, each with a marker line. ` +
		`Allowed: ${lines.join(" | ")}.`;
	const promptSnippet = `Run ${path.basename(config.binary)} through the ${tool} tool with an args array, using only these subcommands: ${subs.map((s) => (s === "" ? "(none)" : s)).join(", ")}.`;
	const promptGuidelines = [
		`Use the ${tool} tool, never a shell, to run ${path.basename(config.binary)}.`,
		`The ${tool} tool takes args as an array of separate strings; it accepts only the subcommands, flags and positional counts listed in its description and rejects anything else.`,
	];
	const length = description.length + promptSnippet.length + promptGuidelines.reduce((n, g) => n + g.length, 0);
	return { description, promptSnippet, promptGuidelines, length };
}

export interface CliValidationContext extends CliNameContext {
	toolIdleMs?: number;
	checkBinary?: boolean;
}

export interface CliValidationResult {
	errors: string[];
	tool: string;
	config?: CliConfig;
	limits?: CliLimits;
	realpath?: string;
	prompt?: CliPromptContribution;
}

export function validateCliConfig(file: string, data: unknown, ctx: CliValidationContext): CliValidationResult {
	const base = path.basename(file);
	const tool = cliToolNameFromFile(base);
	if (tool === undefined) {
		return {
			tool: "",
			errors: [fieldError(file, "file name", `"<tool>${CLI_SUFFIX}" with a safe lowercase tool name`, base)],
		};
	}
	const errors: string[] = checkCliToolName(file, tool, ctx);
	let config: CliConfig;
	try {
		config = validateConfigObject(file, data, cliConfigSchema) as CliConfig;
	} catch (e) {
		errors.push(errorMessage(e));
		return { tool, errors };
	}
	errors.push(...checkGrammarBounds(file, config));
	const limits = effectiveLimits(config);
	if (ctx.toolIdleMs !== undefined) {
		const margin = checkTimeoutMargin(file, limits, ctx.toolIdleMs);
		if (margin) errors.push(margin);
	}
	let realpath: string | undefined;
	if (ctx.checkBinary !== false) {
		const bin = checkBinary(file, config.binary);
		errors.push(...bin.errors);
		realpath = bin.realpath;
	}
	let prompt: CliPromptContribution | undefined = buildPromptContribution(tool, config);
	{
		if (prompt.length > CLI_PROMPT_MAX_CHARS) {
			errors.push(
				fieldError(
					file,
					"subcommands",
					`a grammar whose generated prompt text (description, prompt snippet and guidelines, including the optional description) is at most ${CLI_PROMPT_MAX_CHARS} characters`,
					`${prompt.length} characters`,
				),
			);
		}
	}
	if (errors.length > 0) prompt = undefined;
	return { tool, errors, config, limits, realpath, prompt };
}

const ADVISORY_EXACT = new Set(["config", "plugin", "plugins", "editor", "exec", "eval", "e", "o", "out", "output", "outfile", "outdir", "require", "load", "rcfile", "init-file", "script"]);
const ADVISORY_PREFIX = /^(?:config|plugins?|editor|exec|eval|outfile|outdir|require|load|rcfile|init-file|script|out-(?:file|dir|path)|output-(?:file|dir|path))(?:[-_]|$)/;

function isAdvisoryFlag(flag: string): boolean {
	const name = flag.replace(/^-+/, "").toLowerCase().replace(/_/g, "-");
	if (name === "output-format" || name === "out-of-date") return false;
	return ADVISORY_EXACT.has(name) || ADVISORY_PREFIX.test(name);
}

export function advisoryFlagNames(tool: string, config: CliConfig): string[] {
	const out: string[] = [];
	for (const sub of Object.keys(config.subcommands).sort()) {
		for (const flag of Object.keys(config.subcommands[sub].flags ?? {}).sort()) {
			if (isAdvisoryFlag(flag)) {
				out.push(
					`${tool}: flag ${flag} of ${sub === "" ? "(no subcommand)" : `"${sub}"`} looks like a configuration, plugin, editor, exec or output-path flag; the allowlist still decides, but such a flag can make the program load or run other code or write elsewhere`,
				);
			}
		}
	}
	return out;
}
