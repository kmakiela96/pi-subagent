import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { type ExtensionAPI, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { installCliTool } from "./cli/template.ts";
import { validateCliConfig, type CliConfig } from "./cli/config.ts";
import { parseList } from "./shared/frontmatter.ts";
import {
	CONFIG_SUFFIX,
	createTemplateResolver,
	loadTemplateAndValidateConfig,
	listToolConfigFiles,
	listTemplateNames,
	CLI_SUFFIX,
	type ToolConfigListing,
	type TemplateResolver,
	type ToolTemplate,
	DEFAULT_TEMPLATES_DIR,
} from "./tool-templates/registry.ts";

import { AGENT_DIR_ENV } from "./shared/env.ts";
import { errorMessage } from "./shared/errors.ts";
export { AGENT_DIR_ENV };

interface Planned {
	tool: string;
	cfgPath: string;
	template: ToolTemplate;
	config: unknown;
}

function readAgentTools(agentDir: string): string[] {
	const agentFile = path.join(agentDir, "AGENT.md");
	let content: string;
	try {
		content = fs.readFileSync(agentFile, "utf-8");
	} catch (e) {
		throw new Error(`Subagent runtime: cannot read ${agentFile}: ${errorMessage(e)}; expected an AGENT.md with a "tools:" frontmatter list`);
	}
	let fm: { tools?: unknown };
	try {
		fm = parseFrontmatter<{ tools?: unknown }>(content).frontmatter;
	} catch (e) {
		throw new Error(`Subagent runtime: unparseable frontmatter in ${agentFile} (${errorMessage(e)}); expected a "tools:" list`);
	}
	return parseList(fm.tools);
}

interface PlannedCli {
	tool: string;
	cfgPath: string;
	config: CliConfig;
	realpath: string;
}

export async function planRuntime(
	env: NodeJS.ProcessEnv,
	resolver: TemplateResolver,
): Promise<{ planned: Planned[]; plannedCli: PlannedCli[]; listed: string[] }> {
	const agentDir = env[AGENT_DIR_ENV];
	if (!agentDir) {
		throw new Error(`Subagent runtime: environment variable ${AGENT_DIR_ENV} is not set; expected the absolute path of the agent directory`);
	}
	if (!path.isAbsolute(agentDir)) {
		throw new Error(`Subagent runtime: ${AGENT_DIR_ENV}=${agentDir} is not an absolute path`);
	}
	let st: fs.Stats;
	try {
		st = fs.statSync(agentDir);
	} catch (e) {
		throw new Error(`Subagent runtime: ${AGENT_DIR_ENV}=${agentDir} is not readable: ${errorMessage(e)}`);
	}
	if (!st.isDirectory()) {
		throw new Error(`Subagent runtime: ${AGENT_DIR_ENV}=${agentDir} is not a directory`);
	}
	const toolsDir = path.join(agentDir, "tools");
	let listing: ToolConfigListing;
	try {
		listing = listToolConfigFiles(toolsDir);
	} catch (e) {
		throw new Error(`Subagent runtime: cannot list ${toolsDir}: ${errorMessage(e)}; expected at least one <tool>${CONFIG_SUFFIX} or <tool>${CLI_SUFFIX} file`);
	}
	if (listing.files.length === 0) {
		throw new Error(`Subagent runtime: no <tool>${CONFIG_SUFFIX} or <tool>${CLI_SUFFIX} files in ${toolsDir}; the runtime must not be loaded without template or CLI configs`);
	}
	if (listing.strays.length > 0) {
		throw new Error(`Subagent runtime: unexpected entry ${listing.strays[0]} in tools directory; expected only regular files named <tool>${CONFIG_SUFFIX} or <tool>${CLI_SUFFIX}`);
	}
	const listed = readAgentTools(agentDir);
	const planned: Planned[] = [];
	for (const { path: cfgPath, tool } of listing.entries) {
		if (!listed.includes(tool)) {
			throw new Error(
				`Subagent runtime: ${cfgPath} configures tool "${tool}" which is absent from the tools: list of ${path.join(agentDir, "AGENT.md")} (${listed.join(", ") || "empty"}); expected the tool to be listed so the restriction applies`,
			);
		}
		const { template, config } = await loadTemplateAndValidateConfig(cfgPath, resolver);
		planned.push({ tool, cfgPath, template, config });
	}
	const plannedCli: PlannedCli[] = [];
	const templateNames = listTemplateNames(resolver.dir);
	const cliErrors: string[] = [];
	for (const { path: cfgPath, tool } of listing.cliEntries) {
		let data: unknown;
		try {
			data = JSON.parse(fs.readFileSync(cfgPath, "utf-8"));
		} catch (e) {
			cliErrors.push(`${cfgPath}: cannot read CLI config as JSON (${errorMessage(e)}); expected a JSON object`);
			continue;
		}
		const checked = validateCliConfig(cfgPath, data, { agentTools: listed, templateNames, checkBinary: true });
		if (checked.errors.length > 0 || !checked.config || !checked.realpath) {
			cliErrors.push(...checked.errors);
			continue;
		}
		plannedCli.push({ tool, cfgPath, config: checked.config, realpath: checked.realpath });
	}
	if (cliErrors.length > 0) {
		throw new Error(`Subagent runtime: invalid CLI configuration:\n${cliErrors.map((e) => `- ${e}`).join("\n")}`);
	}
	return { planned, plannedCli, listed };
}

const OWN_PATH = fileURLToPath(import.meta.url);

function samePath(a: string, b: string): boolean {
	const real = (x: string) => {
		try {
			return fs.realpathSync(x);
		} catch {
			return path.resolve(x);
		}
	};
	return real(a) === real(b);
}

export function findUnconfirmed(
	tools: ReadonlyArray<{ name: string; sourceInfo?: { source?: string; path?: string } }>,
	expected: readonly string[],
	ownPath: string,
	active: readonly string[],
	cliNames: readonly string[] = [],
): string[] {
	const problems: string[] = [];
	for (const name of expected) {
		const info = tools.find((t) => t.name === name);
		const isCli = cliNames.includes(name);
		if (!info) problems.push(`tool "${name}" is not registered`);
		else if (!info.sourceInfo || info.sourceInfo.source === "builtin") {
			problems.push(isCli ? `tool "${name}" is owned by a pi built-in, not by this runtime` : `tool "${name}" is still the built-in; the template override did not take effect`);
		} else if (typeof info.sourceInfo.path !== "string" || !samePath(info.sourceInfo.path, ownPath)) {
			problems.push(
				isCli
					? `tool "${name}" is registered by ${info.sourceInfo.path ?? "unknown"}, not by this runtime (${ownPath}); another extension registered this name`
					: `tool "${name}" is registered by ${info.sourceInfo.path ?? "unknown"}, not by this runtime (${ownPath}); another extension overrode the template`,
			);
		} else if (!active.includes(name)) {
			problems.push(`tool "${name}" is not in the active tools`);
		}
	}
	return problems;
}

export function findUnlistedActive(active: readonly string[], listed: readonly string[]): string[] {
	return active.filter((name) => !listed.includes(name)).map((name) => `tool "${name}" is active but absent from the agent's tools: list`);
}

export function createRuntime(resolver: TemplateResolver, env: NodeJS.ProcessEnv = process.env, ownPath: string = OWN_PATH) {
	return async function runtime(pi: ExtensionAPI): Promise<void> {
		const { planned, plannedCli, listed } = await planRuntime(env, resolver);
		for (const p of planned) await p.template.install(pi, p.config, p.cfgPath);
		for (const c of plannedCli) installCliTool(pi, c.tool, c.config, c.realpath);
		const expected = [...planned.map((p) => p.tool), ...plannedCli.map((c) => c.tool)];
		pi.on("session_start", () => {
			let problems: string[];
			try {
				const active = pi.getActiveTools();
				problems = [...findUnconfirmed(pi.getAllTools(), expected, ownPath, active, plannedCli.map((c) => c.tool)), ...findUnlistedActive(active, listed)];
			} catch (e) {
				problems = [`cannot enumerate registered tools: ${errorMessage(e)}`];
			}
			if (problems.length === 0) return;
			const msg = `Subagent runtime: override verification failed: ${problems.join("; ")}`;
			try {
				fs.writeSync(2, msg + "\n");
			} catch {}
			process.exit(1);
		});
	};
}

export default createRuntime(createTemplateResolver(DEFAULT_TEMPLATES_DIR));
