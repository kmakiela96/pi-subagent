import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { errorMessage } from "./errors.ts";
import { didYouMean, knownPropertyNames, schemaNodeAt } from "./suggest.ts";
import { Value } from "typebox/value";

export interface Timeouts {

	idleMs: number;

	toolIdleMs: number;

	toolAbsoluteMs: number;

	batchAbsoluteMs: number;
}

export interface ResolvedConfig {
	timeouts: Timeouts;
	outputCapBytes: number;
	retainedBytesPerTask: number;
	maxConcurrency: number;
	maxTasks: number;
	cwdAllowlist: string[];

	knownExtensionTools: Record<string, string[]>;

	confirmProjectAgents: boolean;
}

export const DEFAULT_CONFIG: ResolvedConfig = {
	timeouts: {
		idleMs: 180_000,
		toolIdleMs: 600_000,
		toolAbsoluteMs: 1_800_000,
		batchAbsoluteMs: 7_200_000,
	},
	outputCapBytes: 51_200,
	retainedBytesPerTask: 8_388_608,
	maxConcurrency: 4,
	maxTasks: 8,
	cwdAllowlist: [],
	knownExtensionTools: {},
	confirmProjectAgents: true,
};

export const MAX_TIMER_MS = 2_147_483_647;

const TimeoutsSchema = Type.Object(
	{
		idleMs: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_TIMER_MS })),
		toolIdleMs: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_TIMER_MS })),
		toolAbsoluteMs: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_TIMER_MS })),
		batchAbsoluteMs: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_TIMER_MS })),
	},
	{ additionalProperties: false },
);

const AgentOverrideSchema = Type.Object(
	{
		timeouts: Type.Optional(TimeoutsSchema),
		outputCapBytes: Type.Optional(Type.Integer({ minimum: 1 })),
		retainedBytesPerTask: Type.Optional(Type.Integer({ minimum: 1 })),
		maxConcurrency: Type.Optional(Type.Integer({ minimum: 1 })),
		maxTasks: Type.Optional(Type.Integer({ minimum: 1 })),
	},
	{ additionalProperties: false },
);

export const ConfigSchema = Type.Object(
	{
		timeouts: Type.Optional(TimeoutsSchema),
		outputCapBytes: Type.Optional(Type.Integer({ minimum: 1 })),
		retainedBytesPerTask: Type.Optional(Type.Integer({ minimum: 1 })),
		maxConcurrency: Type.Optional(Type.Integer({ minimum: 1 })),
		maxTasks: Type.Optional(Type.Integer({ minimum: 1 })),
		cwdAllowlist: Type.Optional(Type.Array(Type.String())),
		knownExtensionTools: Type.Optional(Type.Record(Type.String(), Type.Array(Type.String()))),
		confirmProjectAgents: Type.Optional(Type.Boolean()),
		agents: Type.Optional(Type.Record(Type.String(), AgentOverrideSchema)),
	},
	{ additionalProperties: false },
);

type RawConfig = Static<typeof ConfigSchema>;

export class ConfigError extends Error {}

export function configFilePath(agentDir = getAgentDir()): string {
	return path.join(agentDir, "extensions", "subagent.json");
}

function validateAllowlistEntry(entry: string, file: string): string {
	function fail(why: string): never {
		throw new ConfigError(`${file}: invalid cwdAllowlist entry ${JSON.stringify(entry)} — ${why}`);
	}
	if (!entry.trim()) fail("empty");
	if (!path.isAbsolute(entry)) fail("must be an absolute path");
	if (/[*?[\]]/.test(entry)) fail("must not contain glob characters");
	if (entry.split(path.sep).includes("..")) fail("must not contain '..' segments");

	let real: string;
	try {
		real = fs.realpathSync.native(entry);
	} catch {
		fail("does not exist (it is resolved through symlinks before use)");
	}
	if (real === path.parse(real).root) fail("resolves to a filesystem root — state 'containment off' explicitly instead");
	const home = fs.realpathSync.native(os.homedir());
	if (real === home) {
		fail("resolves to the user's home directory — state 'containment off' explicitly instead");
	}
	const rel = path.relative(real, home);
	if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
		fail("resolves to an ancestor of the user's home directory — state 'containment off' explicitly instead");
	}
	return real;
}

function mergeOverride(base: ResolvedConfig, over: RawConfig | undefined): ResolvedConfig {
	if (!over) return base;
	return {
		...base,
		timeouts: { ...base.timeouts, ...(over.timeouts ?? {}) },
		outputCapBytes: over.outputCapBytes ?? base.outputCapBytes,
		retainedBytesPerTask: over.retainedBytesPerTask ?? base.retainedBytesPerTask,
		maxConcurrency: over.maxConcurrency ?? base.maxConcurrency,
		maxTasks: over.maxTasks ?? base.maxTasks,
	};
}

function describeConfigError(e: { instancePath?: string; message?: string; params?: Record<PropertyKey, unknown> }): string[] {
	const where = e.instancePath || "(root)";
	const extra = e.params?.additionalProperties;
	if (Array.isArray(extra) && extra.length > 0) {
		const names = knownPropertyNames(schemaNodeAt(ConfigSchema, e.instancePath ?? ""));
		const timeoutKeys = knownPropertyNames(schemaNodeAt(ConfigSchema, "/timeouts"));
		return extra.map((k) => {
			const key = String(k);
			const prefix = e.instancePath ? `${e.instancePath.replace(/^\//, "").replace(/\//g, ".")}.` : "";
			const hint = timeoutKeys.includes(key) ? ` (did you mean "${prefix}timeouts.${key}"?)` : didYouMean(key, names);
			return `  ${where}: unrecognized key "${key}"${hint}`;
		});
	}
	return [`  ${where}: ${e.message}`];
}

export interface LoadedConfig {

	base: ResolvedConfig;

	forAgent(agentName: string): ResolvedConfig;

	sourcePath: string | null;
}

export function loadConfig(agentDir = getAgentDir()): LoadedConfig {
	const file = configFilePath(agentDir);
	let raw: RawConfig = {};
	let sourcePath: string | null = null;

	if (fs.existsSync(file)) {
		sourcePath = file;
		let text: string;
		try {
			text = fs.readFileSync(file, "utf-8");
		} catch (e) {
			throw new ConfigError(`${file}: unreadable (${errorMessage(e)})`);
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch (e) {
			throw new ConfigError(`${file}: invalid JSON (${errorMessage(e)})`);
		}
		if (!Value.Check(ConfigSchema, parsed)) {
			const all = [...Value.Errors(ConfigSchema, parsed)];
			const hasAdditional = all.some((e) => Array.isArray((e.params as Record<PropertyKey, unknown> | undefined)?.additionalProperties));
			const errors = all
				.filter((e) => !(hasAdditional && /schema is false/i.test(String(e.message))))
				.slice(0, 10)
				.flatMap((e) => describeConfigError(e))
				.join("\n");
			throw new ConfigError(`${file}: invalid configuration\n${errors}`);
		}
		raw = parsed;
	}

	const allowlist = (raw.cwdAllowlist ?? []).map((e) => validateAllowlistEntry(e, sourcePath ?? file));

	const base: ResolvedConfig = {
		...mergeOverride(DEFAULT_CONFIG, raw),
		cwdAllowlist: allowlist,
		knownExtensionTools: raw.knownExtensionTools ?? {},
		confirmProjectAgents: raw.confirmProjectAgents ?? true,
	};

	return {
		base,
		sourcePath,
		forAgent(agentName: string) {
			return mergeOverride(base, raw.agents?.[agentName]);
		},
	};
}
