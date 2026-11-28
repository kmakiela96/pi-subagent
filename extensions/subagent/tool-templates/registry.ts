import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import { CAPABILITY_TOOLS, type Capability } from "../policy/escape-hatches.ts";
import { errorMessage } from "../shared/errors.ts";
import { didYouMean, knownPropertyNames, schemaNodeAt } from "../shared/suggest.ts";

export interface ToolTemplate {
	configSchema: TSchema;
	install: (pi: unknown, cfg: unknown, srcPath: string) => void | Promise<void>;
	capability: Capability;
}

export class NoTemplateError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "NoTemplateError";
	}
}

export const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
export const CONFIG_SUFFIX = ".config.json";
export const CLI_SUFFIX = ".cli.json";
export const CLI_TEMPLATE_NAME = "cli";

export function cliToolNameFromFile(fileName: string): string | undefined {
	if (path.basename(fileName) !== fileName || !fileName.endsWith(CLI_SUFFIX)) return undefined;
	const name = fileName.slice(0, -CLI_SUFFIX.length);
	return isSafeToolName(name) ? name : undefined;
}

export function listTemplateNames(templatesDir: string): string[] {
	let names: string[];
	try {
		names = fs.readdirSync(templatesDir);
	} catch {
		return [];
	}
	const out = new Set<string>();
	for (const n of names) {
		for (const ext of [".ts", ".mjs", ".js"]) {
			if (n.endsWith(ext)) out.add(n.slice(0, -ext.length));
		}
	}
	out.delete(CLI_TEMPLATE_NAME);
	return [...out].sort();
}

export const DEFAULT_TEMPLATES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "templates");

export function restrictedToolInfo(
	template: Pick<ToolTemplate, "capability">,
): { capability: Capability; valid: true } {
	return { capability: template.capability, valid: true };
}

export function isSafeToolName(name: unknown): name is string {
	return typeof name === "string" && TOOL_NAME_PATTERN.test(name);
}

export function toolNameFromConfigFile(fileName: string): string {
	const base = path.basename(fileName);
	if (base !== fileName || !fileName.endsWith(CONFIG_SUFFIX)) {
		throw new Error(`Invalid tool config file name "${fileName}": expected "<tool>${CONFIG_SUFFIX}"`);
	}
	const name = fileName.slice(0, -CONFIG_SUFFIX.length);
	if (!isSafeToolName(name)) {
		throw new Error(`Invalid tool name "${name}" in "${fileName}": must match ${TOOL_NAME_PATTERN}`);
	}
	return name;
}

function assertNotAgentDir(dir: string): void {
	const resolved = path.resolve(dir);
	const segs = resolved.split(path.sep);
	for (let i = 0; i < segs.length - 1; i++) {
		if (segs[i] === CONFIG_DIR_NAME && segs[i + 1] === "agents") {
			throw new Error(`Refusing templates directory inside an agents directory: ${resolved}`);
		}
	}
	const userAgents = path.resolve(getAgentDir(), "agents");
	if (resolved === userAgents || resolved.startsWith(userAgents + path.sep)) {
		throw new Error(`Refusing templates directory inside an agents directory: ${resolved}`);
	}
}

export interface TemplateResolver {
	dir: string;
	resolveTemplatePath(toolName: string): string;
	resolveTemplatePathForConfigFile(configFileName: string): string;
}

export function createTemplateResolver(templatesDir: string): TemplateResolver {
	const resolveTemplatePath = (toolName: string): string => {
		if (!isSafeToolName(toolName)) {
			throw new Error(`Invalid tool name ${JSON.stringify(toolName)}: must match ${TOOL_NAME_PATTERN}`);
		}
		if (toolName === CLI_TEMPLATE_NAME) {
			throw new Error(
				`Tool name "${CLI_TEMPLATE_NAME}" is reserved for the shared CLI template and cannot be configured as a template override (tools/${CLI_TEMPLATE_NAME}${CONFIG_SUFFIX}); CLI tools are configured as tools/<tool>${CLI_SUFFIX}`,
			);
		}
		assertNotAgentDir(templatesDir);
		let root: string;
		try {
			root = fs.realpathSync(templatesDir);
		} catch {
			throw new NoTemplateError(`No template for tool "${toolName}" in ${templatesDir}`);
		}
		assertNotAgentDir(root);
		for (const ext of [".ts", ".mjs", ".js"]) {
			const candidate = path.join(root, toolName + ext);
			let st: fs.Stats;
			try {
				st = fs.lstatSync(candidate);
			} catch {
				continue;
			}
			if (st.isSymbolicLink() || !st.isFile()) continue;
			const real = fs.realpathSync(candidate);
			if (path.dirname(real) !== root) continue;
			return real;
		}
		throw new NoTemplateError(`No template for tool "${toolName}" in ${root}`);
	};
	return {
		dir: templatesDir,
		resolveTemplatePath,
		resolveTemplatePathForConfigFile: (configFileName) =>
			resolveTemplatePath(toolNameFromConfigFile(path.basename(configFileName))),
	};
}

const productionResolver = createTemplateResolver(DEFAULT_TEMPLATES_DIR);

export function resolveTemplatePath(toolName: string): string {
	return productionResolver.resolveTemplatePath(toolName);
}

export function resolveTemplatePathForConfigFile(configFileName: string): string {
	return productionResolver.resolveTemplatePathForConfigFile(configFileName);
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null;
}

function checkSchemaClosed(schema: unknown, where: string): void {
	if (!isRecord(schema)) return;
	if (schema.type === "object") {
		if (schema.additionalProperties !== false) {
			throw new Error(`Template contract violation: object schema at ${where} must set additionalProperties to false`);
		}
		for (const [k, v] of Object.entries(isRecord(schema.properties) ? schema.properties : {})) checkSchemaClosed(v, `${where}.${k}`);
	}
	if (schema.items) checkSchemaClosed(schema.items, `${where}[]`);
	for (const kw of ["anyOf", "allOf", "oneOf"]) {
		const list = schema[kw];
		if (Array.isArray(list)) list.forEach((s: unknown, i: number) => checkSchemaClosed(s, `${where}.${kw}[${i}]`));
	}
}

export function assertTemplateContract(mod: unknown): ToolTemplate {
	const m = mod as Partial<ToolTemplate> | null;
	if (!m || typeof m !== "object") throw new Error("Template contract violation: module is not an object");
	const schema: (TSchema & { type?: unknown }) | undefined = m.configSchema;
	if (!schema || typeof schema !== "object" || schema.type !== "object") {
		throw new Error("Template contract violation: configSchema must be an object schema");
	}
	checkSchemaClosed(schema, "(root)");
	if (typeof m.install !== "function") throw new Error("Template contract violation: install must be a function");
	const allowed = Object.keys(CAPABILITY_TOOLS).filter((c) => c !== "exec");
	if (typeof m.capability !== "string" || !allowed.includes(m.capability)) {
		throw new Error(`Template contract violation: capability must be one of ${allowed.join(", ")} (exec is reserved for the built-in exec hatches)`);
	}
	return m as ToolTemplate;
}

function topLevelKeys(schema: TSchema): string {
	const names = knownPropertyNames(schemaNodeAt(schema, ""));
	return names.length > 0 ? names.join(", ") : "(none)";
}

export function validateConfigFile(configPath: string, schema: TSchema): unknown {
	let raw: string;
	try {
		raw = fs.readFileSync(configPath, "utf-8");
	} catch (e) {
		throw new Error(`Cannot read tool config ${configPath}: ${errorMessage(e)}`);
	}
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch (e) {
		throw new Error(`Invalid tool config ${configPath}: unparseable JSON (${errorMessage(e)}); expected a JSON object. Allowed top-level keys: ${topLevelKeys(schema)}`);
	}
	return validateConfigObject(configPath, data, schema);
}

function stringList(params: Record<PropertyKey, unknown> | undefined, key: string): string[] | undefined {
	const v = params?.[key];
	return Array.isArray(v) ? (v as string[]) : undefined;
}

function valueAt(data: unknown, instancePath: string): unknown {
	let cur: unknown = data;
	for (const raw of instancePath.split("/").filter((x) => x !== "")) {
		if (typeof cur !== "object" || cur === null) return undefined;
		cur = (cur as Record<string, unknown>)[raw.replace(/~1/g, "/").replace(/~0/g, "~")];
	}
	return cur;
}

export function validateConfigObject(label: string, data: unknown, schema: TSchema): unknown {
	if (Value.Check(schema, data)) return data;
	const expected = topLevelKeys(schema);
	const errs = [...Value.Errors(schema, data)];
	const hasAdditional = errs.some((e) => stringList(e.params, "additionalProperties") !== undefined);
	const lines: string[] = [];
	for (const err of errs) {
		const p: string = err.instancePath ?? "";
		const additional = stringList(err.params, "additionalProperties");
		const required = stringList(err.params, "requiredProperties");
		const base = p ? p.replace(/^\//, "").replace(/\//g, ".") : "";
		const join = (k: string) => (base ? base + "." : "") + k;
		if (hasAdditional && /schema is false/i.test(String(err.message))) continue;
		if (additional && additional.length) {
			const node = schemaNodeAt(schema, p);
			const names = knownPropertyNames(node);
			const parts = additional.map((k) => `unrecognized key "${join(k)}"${didYouMean(k, names)}`);
			lines.push(...parts);
		} else if (required && required.length) {
			for (const k of required) lines.push(`missing required key "${join(k)}"`);
		} else {
			const value = valueAt(data, p);
			const found = JSON.stringify(value) ?? String(value);
			lines.push(`key "${base || "(root)"}": ${err.message}; found ${found.length > 80 ? `${found.slice(0, 80)}...` : found}`);
		}
	}
	throw new Error(`Invalid tool config ${label}: ${[...new Set(lines)].join("; ")}. Allowed top-level keys: ${expected}`);
}

export async function loadTemplateAndValidateConfig(
	configPath: string,
	resolver: TemplateResolver = productionResolver,
): Promise<{ template: ToolTemplate; config: unknown; templatePath: string }> {
	const templatePath = resolver.resolveTemplatePathForConfigFile(path.basename(configPath));
	const mod = await import(pathToFileURL(templatePath).href);
	const template = assertTemplateContract(mod);
	const config = validateConfigFile(configPath, template.configSchema);
	return { template, config, templatePath };
}

export async function loadTemplateAndValidateConfigObject(
	toolName: string,
	data: unknown,
	resolver: TemplateResolver = productionResolver,
): Promise<{ template: ToolTemplate; config: unknown; templatePath: string }> {
	const templatePath = resolver.resolveTemplatePath(toolName);
	const mod = await import(pathToFileURL(templatePath).href);
	const template = assertTemplateContract(mod);
	const config = validateConfigObject(`tools/${toolName}${CONFIG_SUFFIX}`, data, template.configSchema);
	return { template, config, templatePath };
}

export interface ToolConfigEntry {
	file: string;
	path: string;
	tool: string;
}

export interface ToolConfigListing {
	toolsDir: string;
	files: string[];
	entries: ToolConfigEntry[];
	cliEntries: ToolConfigEntry[];
	strays: string[];
}

export function listToolConfigFiles(toolsDir: string): ToolConfigListing {
	const files = fs.readdirSync(toolsDir).sort();
	const entries: ToolConfigEntry[] = [];
	const cliEntries: ToolConfigEntry[] = [];
	const strays: string[] = [];
	const isRegularFile = (full: string): boolean => {
		try {
			return fs.statSync(full).isFile();
		} catch {
			return false;
		}
	};
	for (const file of files) {
		const full = path.join(toolsDir, file);
		const cliTool = cliToolNameFromFile(file);
		if (cliTool !== undefined) {
			if (isRegularFile(full)) cliEntries.push({ file, path: full, tool: cliTool });
			else strays.push(full);
			continue;
		}
		let tool: string | undefined;
		try {
			tool = toolNameFromConfigFile(file);
			if (!isRegularFile(full)) tool = undefined;
		} catch {
			tool = undefined;
		}
		if (tool === undefined) strays.push(full);
		else entries.push({ file, path: full, tool });
	}
	return { toolsDir, files, entries, cliEntries, strays };
}
