import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import fsDefault from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { createRuntime } from "../../extensions/subagent/subagent-runtime.ts";
import { createTemplateResolver, listTemplateNames } from "../../extensions/subagent/tool-templates/registry.ts";
import { buildPromptContribution, CLI_PROMPT_MAX_CHARS, MAX_ARGS } from "../../extensions/subagent/cli/config.ts";
import * as cliTemplate from "../../extensions/subagent/cli/template.ts";
import { mkTmpDir } from "../support/paths.ts";
import { importSrc, CLI_TEMPLATE, EXTENSION_ENTRY, RUNTIME, TEMPLATES_DIR } from "../support/src.ts";
import { makeFakeExtensionApi, makeFakeCtx, asExtensionApi, asToolContext, requireTool } from "../support/unit-harness.ts";
import { makeDispatchEnv, fakePiOverlay, withEnv, startSession } from "../support/dispatch-harness.ts";
import { agentDefinition, type CliConfigInput, type WriteTemplateConfig } from "../support/agents.ts";
import { asForbiddenApi, asRuntimeApi, makeFakeRuntimePi, makeForbiddenRuntimePi, parseArgsSchema, type FakeRuntimePi, type FakeToolOwner } from "../support/cli-tool.ts";
import { stubBinary, makeChildDir, makeResolver } from "../support/cli-fixtures.ts";
import { at } from "../support/at.ts";

function cliObj(extra: Partial<CliConfigInput> = {}): CliConfigInput {
	return {
		binary: stubBinary(),
		description: "Jira.",
		subcommands: { "issue view": { flags: { "--json": "boolean" }, positionals: { min: 1, max: 1 } }, version: {} },
		...extra,
	};
}

function cliCfg(extra: Partial<CliConfigInput> = {}): string {
	return JSON.stringify(cliObj(extra));
}

function cliCfgWithUnknownKey(): string {
	return JSON.stringify({ ...cliObj(), bogus: 1 });
}

const childDir = makeChildDir;

const resolver = makeResolver;

async function load(dir: string, ownPath?: string): Promise<FakeRuntimePi> {
	const pi = makeFakeRuntimePi(ownPath);
	await createRuntime(resolver(), { PI_SUBAGENT_DIR: dir }, ownPath)(asRuntimeApi(pi));
	return pi;
}

interface BrokenCase {
	readonly files: () => Readonly<Record<string, string>>;
	readonly tools?: string;
	readonly re: RegExp;
}

const BROKEN = {
	"unparseable JSON": { files: () => ({ "jira.cli.json": "{" }), re: /cannot read CLI config/ },
	"missing binary": { files: () => ({ "jira.cli.json": cliCfg({ binary: "/nonexistent/zzz" }) }), re: /binary/ },
	"schema error": { files: () => ({ "jira.cli.json": cliCfgWithUnknownKey() }), re: /bogus/ },
	"stem not listed": { files: () => ({ "jira.cli.json": cliCfg() }), tools: "[read]", re: /tool name/ },
	"stray file": { files: () => ({ "jira.cli.json": cliCfg(), "notes.txt": "x" }), re: /unexpected entry/ },
} satisfies Record<string, BrokenCase>;

for (const [name, spec] of Object.entries<BrokenCase>(BROKEN)) {
	test(`runtime throws at load and registers nothing: ${name}`, async () => {
		const pi = makeForbiddenRuntimePi();
		const dir = childDir(spec.files(), spec.tools);
		await assert.rejects(createRuntime(resolver(), { PI_SUBAGENT_DIR: dir })(asForbiddenApi(pi)), spec.re);
	});
}

test("one valid CLI config registers exactly one tool named by the stem, args-only schema, bounded prompt", async () => {
	const config = cliObj();
	const dir = childDir({ "jira.cli.json": JSON.stringify(config) });
	const pi = await load(dir);
	assert.deepEqual(pi.tools.map((t) => t.name), ["jira"]);
	assert.deepEqual(pi.handlers.map((h) => h[0]), ["session_start"]);
	const t = at(pi.tools, 0);
	const schema = parseArgsSchema(t.parameters);
	assert.equal(schema.additionalProperties, false);
	assert.deepEqual(schema.propertyNames, ["args"]);
	assert.equal(schema.maxItems, MAX_ARGS);
	assert.equal(schema.itemMaxLength, 4096);
	const onDisk: unknown = JSON.parse(fs.readFileSync(path.join(dir, "tools", "jira.cli.json"), "utf8"));
	assert.deepEqual(onDisk, config);
	const prompt = buildPromptContribution("jira", config);
	assert.equal(t.description, prompt.description);
	assert.equal(t.promptSnippet, prompt.promptSnippet);
	assert.deepEqual(t.promptGuidelines, prompt.promptGuidelines);
	assert.ok(prompt.length <= CLI_PROMPT_MAX_CHARS);
	assert.ok(t.promptGuidelines);
	for (const g of t.promptGuidelines) assert.match(g, /\bjira\b/);
});

test("two CLI configs plus none else register exactly two tools", async () => {
	const dir = childDir({ "jira.cli.json": cliCfg(), "gh.cli.json": cliCfg() }, "[jira, gh]");
	const pi = await load(dir);
	assert.deepEqual(pi.tools.map((t) => t.name).sort(), ["gh", "jira"]);
});

test("registered tool rejects a bad argv before any spawn and has no stub left", async () => {
	const pi = await load(childDir({ "jira.cli.json": cliCfg() }));
	const t = at(pi.tools, 0);
	await assert.rejects(t.execute("id", { args: ["rm", "-rf"] }, undefined, undefined, asToolContext(makeFakeCtx())), /rejected/);
	assert.doesNotMatch(t.description, /not implemented|nothing was run/);
	assert.match(t.description, /Runs the pinned program/);
	assert.match(t.description, /no shell/);
});

interface StartHandlerRun {
	readonly exits: readonly (number | string | null | undefined)[];
	readonly errs: readonly (readonly [number, string])[];
}

function runStartHandler(pi: FakeRuntimePi): StartHandlerRun {
	const h = at(pi.handlers.filter((x) => x[0] === "session_start"), 0)[1];
	const exits: (number | string | null | undefined)[] = [];
	const realExit = process.exit;
	const realWrite = fsDefault.writeSync;
	const errs: (readonly [number, string])[] = [];
	const fakeExit = (c?: number | string | null): never => {
		exits.push(c);
		throw new Error("exit");
	};
	const fakeWrite = (fd: number, m: string | NodeJS.ArrayBufferView): number => {
		errs.push([fd, String(m)]);
		return String(m).length;
	};
	Reflect.set(process, "exit", fakeExit);
	Reflect.set(fsDefault, "writeSync", fakeWrite);
	syncBuiltinESMExports();
	try {
		try {
			h();
		} catch (e) {
			if (!(e instanceof Error) || e.message !== "exit") throw e;
		}
	} finally {
		Reflect.set(process, "exit", realExit);
		Reflect.set(fsDefault, "writeSync", realWrite);
		syncBuiltinESMExports();
	}
	return { exits, errs };
}

test("session start: matching registry with active CLI tool passes", async () => {
	const own = RUNTIME;
	const pi = await load(childDir({ "jira.cli.json": cliCfg() }), own);
	pi.active = ["jira"];
	pi.all = [{ name: "jira", sourceInfo: { source: "cli", path: own } }];
	assert.deepEqual(runStartHandler(pi).exits, []);
});

const OWN = RUNTIME;

interface MismatchCase {
	readonly all: readonly FakeToolOwner[];
	readonly active: readonly string[];
	readonly re: RegExp;
}

const MISMATCH = {
	"not registered": { all: [], active: ["jira"], re: /"jira" is not registered/ },
	"built-in owner": { all: [{ name: "jira", sourceInfo: { source: "builtin", path: "<builtin:jira>" } }], active: ["jira"], re: /owned by a pi built-in, not by this runtime/ },
	"other extension owner": { all: [{ name: "jira", sourceInfo: { source: "cli", path: "/other/ext.mjs" } }], active: ["jira"], re: /another extension registered this name/ },
	"not active": { all: [{ name: "jira", sourceInfo: { source: "cli", path: OWN } }], active: [], re: /not in the active tools/ },
	"extra active tool": { all: [{ name: "jira", sourceInfo: { source: "cli", path: OWN } }], active: ["jira", "bash"], re: /"bash" is active but absent/ },
} satisfies Record<string, MismatchCase>;

for (const [name, m] of Object.entries<MismatchCase>(MISMATCH)) {
	test(`session start: CLI ownership mismatch (${name}) reports on stderr and exits 1`, async () => {
		const pi = await load(childDir({ "jira.cli.json": cliCfg() }), OWN);
		pi.active = [...m.active];
		pi.all = m.all;
		const { exits, errs } = runStartHandler(pi);
		assert.deepEqual(exits, [1]);
		const first = at(errs, 0);
		assert.equal(first[0], 2);
		assert.match(first[1], m.re);
	});
}

function importClosure(entry: string): string[] {
	const seen = new Set<string>();
	const walk = (file: string): void => {
		if (seen.has(file)) return;
		seen.add(file);
		const text = fs.readFileSync(file, "utf8");
		for (const m of text.matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)) {
			const rel = m[1];
			if (rel === undefined) continue;
			const next = path.resolve(path.dirname(file), rel);
			if (fs.existsSync(next) && fs.statSync(next).isFile()) walk(next);
		}
	};
	walk(entry);
	return [...seen];
}

test("structural: the parent extension never imports the cli template or any template module", () => {
	const closure = importClosure(EXTENSION_ENTRY);
	assert.ok(closure.length > 5);
	assert.ok(!closure.includes(CLI_TEMPLATE));
	assert.ok(!closure.includes(RUNTIME));
	for (const f of closure) assert.ok(!f.startsWith(TEMPLATES_DIR + path.sep), f);
});

test("structural: the parent session registry never contains a CLI tool", async () => {
	const env = makeDispatchEnv("cliR", { log: true, capture: "capture.log" });
	agentDefinition(env.root, "a", {
		tools: ["jira"],
		description: "a desc",
		rawToolFiles: { "jira.cli.json": cliCfg() },
	});
	const overlay = fakePiOverlay(env);
	await withEnv(overlay, async () => {
		const api = makeFakeExtensionApi();
		const mod = await importSrc<typeof import("../../extensions/subagent/index.ts")>(EXTENSION_ENTRY);
		mod.default(asExtensionApi(api.pi));
		const ctx = makeFakeCtx({ cwd: env.project });
		await startSession(api.state, ctx);
		assert.ok(!("jira" in api.state.tools));
		assert.ok(Object.keys(api.state.tools).every((n) => n === "subagent" || n === "scaffold_agent"), Object.keys(api.state.tools).join());
		assert.ok(!JSON.stringify(requireTool(api.state).description).includes("jira-bin"));
	});
});

test("template module exposes no template contract and is not listed or resolvable as a template", () => {
	assert.ok(!listTemplateNames(TEMPLATES_DIR).includes("cli"));
	assert.equal(typeof cliTemplate.installCliTool, "function");
});

test("mixed agent: template override plus CLI tool registers exactly both and passes ownership", async () => {
	const own = RUNTIME;
	const res = createTemplateResolver(TEMPLATES_DIR);
	const write = { blockedPaths: ["src/**"] } satisfies WriteTemplateConfig;
	const dir = childDir({ "write.config.json": JSON.stringify(write), "jira.cli.json": cliCfg() }, "[write, jira]");
	const pi = makeFakeRuntimePi(own);
	await createRuntime(res, { PI_SUBAGENT_DIR: dir }, own)(asRuntimeApi(pi));
	assert.deepEqual(pi.tools.map((t) => t.name).sort(), ["jira", "write"]);
	pi.active = ["write", "jira"];
	pi.all = pi.tools.map((t) => ({ name: t.name, sourceInfo: { source: "ext", path: own } }));
	assert.deepEqual(runStartHandler(pi).exits, []);
	pi.all = [{ name: "write", sourceInfo: { source: "ext", path: own } }, { name: "jira", sourceInfo: { source: "ext", path: "/other/ext.mjs" } }];
	const bad = runStartHandler(pi);
	assert.deepEqual(bad.exits, [1]);
	assert.match(at(bad.errs, 0)[1], /"jira" is registered by \/other\/ext\.mjs/);
});

test("atomicity: one valid and one broken CLI config registers nothing", async () => {
	const pi = makeForbiddenRuntimePi();
	const dir = childDir({ "jira.cli.json": cliCfg(), "gh.cli.json": "{" }, "[jira, gh]");
	await assert.rejects(createRuntime(resolver(), { PI_SUBAGENT_DIR: dir })(asForbiddenApi(pi)), /gh\.cli\.json/);
});

test("a CLI name colliding with a template name at runtime load throws and registers nothing", async () => {
	const tplDir = mkTmpDir("cliR-coll-");
	fs.writeFileSync(path.join(tplDir, "jira.ts"), "export default {};\n");
	const pi = makeForbiddenRuntimePi();
	const dir = childDir({ "jira.cli.json": cliCfg() });
	await assert.rejects(createRuntime(createTemplateResolver(tplDir), { PI_SUBAGENT_DIR: dir })(asForbiddenApi(pi)), /template/i);
});

test("a CLI name equal to a built-in (read.cli.json) throws at load and registers nothing", async () => {
	const pi = makeForbiddenRuntimePi();
	const dir = childDir({ "read.cli.json": cliCfg() }, "[read]");
	await assert.rejects(createRuntime(resolver(), { PI_SUBAGENT_DIR: dir })(asForbiddenApi(pi)));
});
