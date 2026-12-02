import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runScaffoldCommand, runScaffoldTool, buildScaffoldContext, SCAFFOLD_USAGE, type HostScaffoldEnv, type CommandUi } from "../../extensions/subagent/scaffold/entry.ts";
import { discoverAgents } from "../../extensions/subagent/agents/discovery.ts";
import { validateAgentToolConfigs } from "../../extensions/subagent/agents/validation.ts";
import { makeCliFixtures, cliConfig } from "../support/cli-fixtures.ts";
import type { WriteTemplateConfig } from "../support/agents.ts";
import { makeResolvedConfig } from "../support/config.ts";
import { applyEnv } from "../support/env.ts";
import { at } from "../support/at.ts";
import type { LoadedConfig, ResolvedConfig, ScaffoldInput } from "../support/types.ts";

const fx = makeCliFixtures("cli-scaffold-");

const CLI = cliConfig(fx.argvrec);
const WRITE = { blockedPaths: ["src/**"] } satisfies WriteTemplateConfig;

type ScaffoldEnv = HostScaffoldEnv & { ui: CommandUi };
type ConfigStub = Pick<LoadedConfig, "forAgent" | "base">;
type Configs = Readonly<Record<string, unknown>>;

function snapshot(dir: string): string[] {
	const out: string[] = [];
	if (!fs.existsSync(dir)) return out;
	const walk = (d: string): void => {
		for (const e of fs.readdirSync(d, { withFileTypes: true })) {
			const full = path.join(d, e.name);
			if (e.isDirectory()) walk(full);
			else out.push(path.relative(dir, full) + ":" + fs.readFileSync(full, "utf-8"));
		}
	};
	walk(dir);
	return out.sort();
}

interface RootFixture {
	readonly root: string;
	readonly env: ScaffoldEnv;
	readonly calls: { confirm: number };
	readonly userDir: string;
}

async function withRoot<T>(fn: (fixture: RootFixture) => Promise<T>): Promise<T> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "cli-sc-"));
	const restore = applyEnv({ PI_CODING_AGENT_DIR: path.join(root, "pi") });
	const calls = { confirm: 0 };
	const env: ScaffoldEnv = {
		cwd: root,
		hasUI: true,
		isProjectTrusted: () => true,
		ui: {
			confirm: async () => (calls.confirm++, true),
			input: async () => undefined,
			notify: () => {},
		},
	};
	try {
		return await fn({ root, env, calls, userDir: path.join(root, "pi", "agents") });
	} finally {
		restore();
		fs.rmSync(root, { recursive: true, force: true });
	}
}

const toolParams = (over: Partial<ScaffoldInput> = {}): Partial<ScaffoldInput> => ({ name: "a", scope: "user", description: "d", tools: ["jira"], templateConfigs: { jira: CLI }, ...over });
const cmd = (name: string, tools: string, configs: Configs, extra = ""): string =>
	`${name} --description d --tools ${tools} --cli-json '${JSON.stringify(configs)}' ${extra}`;

test("CLI-only scaffold writes one tools/<tool>.cli.json and passes dispatch validation", async () => {
	await withRoot(async ({ env, userDir }) => {
		const out = await runScaffoldTool(toolParams(), env);
		assert.equal(out.isError, false, out.text);
		const file = path.join(userDir, "a", "tools", "jira.cli.json");
		assert.equal(fs.readFileSync(file, "utf-8"), JSON.stringify(CLI, null, 2) + "\n");
		assert.deepEqual(fs.readdirSync(path.join(userDir, "a", "tools")), ["jira.cli.json"]);
		const agent = discoverAgents(env.cwd, "user", path.join(env.cwd, "pi")).agents.find((x) => x.name === "a");
		assert.ok(agent, "agent a was not discovered");
		assert.deepEqual(await validateAgentToolConfigs(agent, { maxDepth: 1 }), []);
	});
});

test("mixed scaffold writes the write override and the CLI config; template-named key stays an override", async () => {
	await withRoot(async ({ env, userDir }) => {
		const out = await runScaffoldTool(
			toolParams({ tools: ["read", "write", "jira"], templateConfigs: { write: WRITE, jira: CLI } }),
			env,
		);
		assert.equal(out.isError, false, out.text);
		const dir = path.join(userDir, "a", "tools");
		assert.deepEqual(fs.readdirSync(dir).sort(), ["jira.cli.json", "write.config.json"]);
		const written: unknown = JSON.parse(fs.readFileSync(path.join(dir, "write.config.json"), "utf-8"));
		assert.deepEqual(written, WRITE);
	});
	await withRoot(async ({ env, root }) => {
		const out = await runScaffoldTool(toolParams({ tools: ["write"], templateConfigs: { write: { binary: fx.argvrec } } }), env);
		assert.equal(out.isError, true);
		assert.match(out.text, /write/);
		assert.deepEqual(snapshot(root), []);
	});
});

const BYTE_IDENTICAL_CASES = [
	[["jira"], { jira: CLI }],
	[["read", "write", "jira"], { write: WRITE, jira: { ...CLI, timeoutMs: 20000, description: "Jira" } }],
] as const satisfies readonly (readonly [readonly string[], Configs])[];

test("tool and command produce byte-identical files (P3 h), CLI-only and mixed", async () => {
	for (const [tools, configs] of BYTE_IDENTICAL_CASES) {
		await withRoot(async ({ env, userDir }) => {
			const t = await runScaffoldTool(toolParams({ name: "viatool", tools: [...tools], templateConfigs: configs }), env);
			assert.equal(t.isError, false, t.text);
			const c = await runScaffoldCommand(cmd("viacmd", tools.join(","), configs), env);
			assert.equal(c.isError, false, c.text);
			assert.deepEqual(snapshot(path.join(userDir, "viatool")), snapshot(path.join(userDir, "viacmd")));
		});
	}
});

const stubConfig = (toolIdleMs: number): ConfigStub => ({ forAgent: (): ResolvedConfig => makeResolvedConfig({ timeouts: { toolIdleMs } }), base: makeResolvedConfig() });

const TIGHT = stubConfig(100000);

interface RefusalCase {
	readonly tools?: readonly string[];
	readonly configs: Configs;
	readonly config?: ConfigStub;
	readonly re: RegExp;
}

const REFUSALS = {
	schema: { configs: { jira: { ...CLI, bogus: 1 } }, re: /bogus/ },
	"exec conflict": { tools: ["jira", "bash"], configs: { jira: CLI }, re: /conflicts with CLI tool "jira"/ },
	margin: { configs: { jira: { ...CLI, timeoutMs: 300000 } }, config: TIGHT, re: /strictly less than the agent's effective toolIdleMs \(100000 ms\)/ },
	"name is a built-in": { tools: ["read"], configs: { read: CLI }, re: /pi built-in/ },
	"key not in tools": { tools: ["read"], configs: { jira: CLI }, re: /absent from tools/ },
	"key cli": { tools: ["cli"], configs: { cli: CLI }, re: /reserved/ },
} satisfies Record<string, RefusalCase>;

for (const [label, spec] of Object.entries<RefusalCase>(REFUSALS)) {
	test(`refusal (${label}): both entry points write nothing`, async () => {
		await withRoot(async ({ env, root }) => {
			const e: ScaffoldEnv = spec.config ? { ...env, config: spec.config } : env;
			const tools = spec.tools ?? ["jira"];
			const t = await runScaffoldTool(toolParams({ tools: [...tools], templateConfigs: spec.configs }), e);
			assert.equal(t.isError, true, t.text);
			assert.match(t.text, spec.re);
			assert.deepEqual(snapshot(root), []);
			const c = await runScaffoldCommand(cmd("a", tools.join(","), spec.configs), e);
			assert.equal(c.isError, true, c.text);
			assert.match(c.text, spec.re);
			assert.deepEqual(snapshot(root), []);
		});
	});
}

test("a margin that passes under the default toolIdleMs is accepted", async () => {
	await withRoot(async ({ env }) => {
		const out = await runScaffoldTool(toolParams({ templateConfigs: { jira: { ...CLI, timeoutMs: 300000 } } }), env);
		assert.equal(out.isError, false, out.text);
	});
});

test("ScaffoldContext carries the config, so the per-agent toolIdleMs applies", async () => {
	await withRoot(async ({ env }) => {
		const config: ConfigStub = { forAgent: (n) => makeResolvedConfig({ timeouts: { toolIdleMs: n === "a" ? 100000 : 600000 } }), base: makeResolvedConfig() };
		assert.equal(buildScaffoldContext({ ...env, config }).config, config);
		assert.equal(buildScaffoldContext(env).config, undefined);
		const spec = { ...CLI, timeoutMs: 300000 };
		const a = await runScaffoldTool(toolParams({ templateConfigs: { jira: spec } }), { ...env, config });
		assert.equal(a.isError, true);
		const b = await runScaffoldTool(toolParams({ name: "b", templateConfigs: { jira: spec } }), { ...env, config });
		assert.equal(b.isError, false, b.text);
	});
});

test("warnings: skill named like a CLI tool, and advisory flag names; neither refuses", async () => {
	await withRoot(async ({ env }) => {
		const cfg = { ...CLI, subcommands: { "": { flags: { "--config": "value", "-o": "value", "--verbose": "boolean", "--outdir": "value", "-e": "value", "--require": "value", "--init-file": "value", "--output-format": "value", "--out-of-date": "boolean" } } } } satisfies typeof CLI;
		const out = await runScaffoldTool(toolParams({ skills: ["jira"], templateConfigs: { jira: cfg } }), env);
		assert.equal(out.isError, false, out.text);
		assert.match(out.text, /skill "jira" has the same name as CLI tool "jira"/);
		assert.match(out.text, /flag --config/);
		assert.match(out.text, /flag -o/);
		assert.doesNotMatch(out.text, /flag --verbose/);
		for (const f of ["--outdir", "-e", "--require", "--init-file"]) assert.match(out.text, new RegExp("flag " + f + " "));
		assert.doesNotMatch(out.text, /flag --output-format/);
		assert.doesNotMatch(out.text, /flag --out-of-date/);
	});
});

test("never-clobber and project-scope approval apply to CLI files", async () => {
	await withRoot(async ({ env, userDir, root, calls }) => {
		assert.equal((await runScaffoldTool(toolParams(), env)).isError, false);
		const before = snapshot(userDir);
		const again = await runScaffoldTool(toolParams({ templateConfigs: { jira: { ...CLI, timeoutMs: 1000 } } }), { ...env, hasUI: false });
		assert.equal(again.isError, true);
		assert.match(again.text, /already exists/);
		const viaCmd = await runScaffoldCommand(cmd("a", "jira", { jira: { ...CLI, timeoutMs: 1000 } }), { ...env, hasUI: false });
		assert.equal(viaCmd.isError, true);
		assert.deepEqual(snapshot(userDir), before);

		const noUi = await runScaffoldTool(toolParams({ name: "p", scope: "project" }), { ...env, hasUI: false });
		assert.equal(noUi.isError, true);
		assert.match(noUi.text, /project scope refused/);
		assert.equal(fs.existsSync(path.join(root, ".pi")), false);
		const asked = calls.confirm;
		const ok = await runScaffoldTool(toolParams({ name: "p", scope: "project" }), env);
		assert.equal(ok.isError, false, ok.text);
		assert.equal(calls.confirm, asked + 1);
		assert.ok(fs.existsSync(path.join(root, ".pi", "agents", "p", "tools", "jira.cli.json")));
	});
});

test("command --cli-json parsing: invalid JSON, non-object, conflict with --block-write", async () => {
	await withRoot(async ({ env, root }) => {
		for (const bad of ["{nope", "[1]", "3"]) {
			const out = await runScaffoldCommand(`a --description d --tools jira --cli-json '${bad}'`, env);
			assert.equal(out.isError, true);
			assert.match(out.text, /--cli-json/);
		}
		const clash = await runScaffoldCommand(
			cmd("a", "write", { write: WRITE }, "--block-write 'src/**'"),
			env,
		);
		assert.equal(clash.isError, true);
		assert.match(clash.text, /both configure write/);
		assert.deepEqual(snapshot(root), []);
		assert.match(SCAFFOLD_USAGE, /--cli-json/);
	});
});

test("command path: subcommand with a space and a description with a single quote is byte-identical with the tool path", async () => {
	const cfg = { ...CLI, description: "Jira's CLI", subcommands: { "issue view": { flags: { "--verbose": "boolean" } } } } satisfies typeof CLI;
	await withRoot(async ({ env, userDir }) => {
		const t = await runScaffoldTool(toolParams({ name: "viatool", templateConfigs: { jira: cfg } }), env);
		assert.equal(t.isError, false, t.text);
		const json = JSON.stringify({ jira: cfg }).replace(/'/g, "'\\''");
		const c = await runScaffoldCommand(`viacmd --description d --tools jira --cli-json '${json}'`, env);
		assert.equal(c.isError, false, c.text);
		assert.deepEqual(snapshot(path.join(userDir, "viatool")), snapshot(path.join(userDir, "viacmd")));
	});
});

test("mixed request with a valid template override and an invalid CLI config writes nothing", async () => {
	await withRoot(async ({ env, root }) => {
		const out = await runScaffoldTool(
			toolParams({ tools: ["read", "write", "jira"], templateConfigs: { write: WRITE, jira: { ...CLI, bogus: 1 } } }),
			env,
		);
		assert.equal(out.isError, true);
		assert.match(out.text, /bogus/);
		assert.deepEqual(snapshot(root), []);
	});
});

const TYPOS = [{ writ: WRITE }, { zzz: WRITE }] as const satisfies readonly Configs[];

test("typo'd template key gets a did-you-mean, not a CLI schema dump", async () => {
	for (const configs of TYPOS) {
		await withRoot(async ({ env, root }) => {
			const key = at(Object.keys(configs), 0);
			const t = await runScaffoldTool(toolParams({ tools: [key], templateConfigs: configs }), env);
			assert.equal(t.isError, true);
			assert.match(t.text, /did you mean template "write"\?/);
			assert.doesNotMatch(t.text, /binary/);
			const c = await runScaffoldCommand(cmd("a", key, configs), env);
			assert.match(c.text, /did you mean template "write"\?/);
			assert.deepEqual(snapshot(root), []);
		});
	}
});
