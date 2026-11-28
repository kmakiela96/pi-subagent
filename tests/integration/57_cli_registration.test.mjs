import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import fsDefault from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { mkTmpDir } from "../support/helpers.mjs";
import { SRC, importSrc } from "../support/src.mjs";
import { makeFakeExtensionApi } from "../support/unit-harness.mjs";
import { makeDispatchEnv, writeAgentWithConfigs, fakePiOverlay, withEnv, startSession } from "../support/dispatch-harness.mjs";
import { makeFakeCtx } from "../support/unit-harness.mjs";

const rt = await importSrc("subagent-runtime.ts");
const reg = await importSrc("tool-templates/registry.ts");
const cfg = await importSrc("cli/config.ts");
const tpl = await importSrc("cli/template.ts");

function binary(name = "jira-bin") {
	const file = path.join(mkTmpDir("cliR-bin-"), name);
	fs.writeFileSync(file, "#!/bin/true\n");
	fs.chmodSync(file, 0o755);
	return file;
}

function cliCfg(extra = {}) {
	return JSON.stringify({
		binary: binary(),
		description: "Jira.",
		subcommands: { "issue view": { flags: { "--json": "boolean" }, positionals: { min: 1, max: 1 } }, version: {} },
		...extra,
	});
}

function childDir(files, tools = "[jira]") {
	const dir = mkTmpDir("cliR-child-");
	fs.writeFileSync(path.join(dir, "AGENT.md"), `---\nname: a\ndescription: d\ntools: ${tools}\n---\nbody\n`);
	fs.mkdirSync(path.join(dir, "tools"));
	for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, "tools", n), c);
	return dir;
}

const resolver = () => reg.createTemplateResolver(mkTmpDir("cliR-tpl-"));

async function load(dir, ownPath) {
	const pi = {
		tools: [],
		handlers: [],
		active: [],
		registerTool(t) {
			this.tools.push(t);
		},
		on(e, h) {
			this.handlers.push([e, h]);
		},
		getActiveTools() {
			return this.active;
		},
		getAllTools() {
			return this.all ?? this.tools.map((t) => ({ name: t.name, sourceInfo: { source: "cli", path: ownPath } }));
		},
	};
	await rt.createRuntime(resolver(), { PI_SUBAGENT_DIR: dir }, ownPath)(pi);
	return pi;
}

const BROKEN = {
	"unparseable JSON": { files: () => ({ "jira.cli.json": "{" }), re: /cannot read CLI config/ },
	"missing binary": { files: () => ({ "jira.cli.json": cliCfg({ binary: "/nonexistent/zzz" }) }), re: /binary/ },
	"schema error": { files: () => ({ "jira.cli.json": cliCfg({ bogus: 1 }) }), re: /bogus/ },
	"stem not listed": { files: () => ({ "jira.cli.json": cliCfg() }), tools: "[read]", re: /tool name/ },
	"stray file": { files: () => ({ "jira.cli.json": cliCfg(), "notes.txt": "x" }), re: /unexpected entry/ },
};

for (const [name, spec] of Object.entries(BROKEN)) {
	test(`runtime throws at load and registers nothing: ${name}`, async () => {
		const pi = { registerTool() { throw new Error("must not register"); }, on() { throw new Error("must not subscribe"); } };
		const dir = childDir(spec.files(), spec.tools);
		await assert.rejects(rt.createRuntime(resolver(), { PI_SUBAGENT_DIR: dir })(pi), spec.re);
	});
}

test("one valid CLI config registers exactly one tool named by the stem, args-only schema, bounded prompt", async () => {
	const dir = childDir({ "jira.cli.json": cliCfg() });
	const pi = await load(dir);
	assert.deepEqual(pi.tools.map((t) => t.name), ["jira"]);
	assert.deepEqual(pi.handlers.map((h) => h[0]), ["session_start"]);
	const t = pi.tools[0];
	assert.equal(t.parameters.additionalProperties, false);
	assert.deepEqual(Object.keys(t.parameters.properties), ["args"]);
	assert.equal(t.parameters.properties.args.maxItems, cfg.MAX_ARGS);
	assert.equal(t.parameters.properties.args.items.maxLength, 4096);
	const data = JSON.parse(fs.readFileSync(path.join(dir, "tools", "jira.cli.json"), "utf8"));
	const prompt = cfg.buildPromptContribution("jira", data);
	assert.equal(t.description, prompt.description);
	assert.equal(t.promptSnippet, prompt.promptSnippet);
	assert.deepEqual(t.promptGuidelines, prompt.promptGuidelines);
	assert.ok(prompt.length <= cfg.CLI_PROMPT_MAX_CHARS);
	for (const g of t.promptGuidelines) assert.match(g, /\bjira\b/);
});

test("two CLI configs plus none else register exactly two tools", async () => {
	const dir = childDir({ "jira.cli.json": cliCfg(), "gh.cli.json": cliCfg() }, "[jira, gh]");
	const pi = await load(dir);
	assert.deepEqual(pi.tools.map((t) => t.name).sort(), ["gh", "jira"]);
});

test("registered tool rejects a bad argv before any spawn and has no stub left", async () => {
	const pi = await load(childDir({ "jira.cli.json": cliCfg() }));
	const t = pi.tools[0];
	await assert.rejects(t.execute("id", { args: ["rm", "-rf"] }), /rejected/);
	assert.doesNotMatch(t.description, /not implemented|nothing was run/);
	assert.match(t.description, /Runs the pinned program/);
	assert.match(t.description, /no shell/);
});

function runStartHandler(pi) {
	const h = pi.handlers.find((x) => x[0] === "session_start")[1];
	const exits = [];
	const realExit = process.exit;
	const realWrite = fsDefault.writeSync;
	const errs = [];
	process.exit = (c) => {
		exits.push(c);
		throw new Error("exit");
	};
	fsDefault.writeSync = (fd, m) => {
		errs.push([fd, m]);
		return String(m).length;
	};
	syncBuiltinESMExports();
	try {
		try {
			h();
		} catch (e) {
			if (e.message !== "exit") throw e;
		}
	} finally {
		process.exit = realExit;
		fsDefault.writeSync = realWrite;
		syncBuiltinESMExports();
	}
	return { exits, errs };
}

test("session start: matching registry with active CLI tool passes", async () => {
	const own = SRC("subagent-runtime.ts");
	const pi = await load(childDir({ "jira.cli.json": cliCfg() }), own);
	pi.active = ["jira"];
	pi.all = [{ name: "jira", sourceInfo: { source: "cli", path: own } }];
	assert.deepEqual(runStartHandler(pi).exits, []);
});

const OWN = SRC("subagent-runtime.ts");
const MISMATCH = {
	"not registered": { all: [], active: ["jira"], re: /"jira" is not registered/ },
	"built-in owner": { all: [{ name: "jira", sourceInfo: { source: "builtin", path: "<builtin:jira>" } }], active: ["jira"], re: /owned by a pi built-in, not by this runtime/ },
	"other extension owner": { all: [{ name: "jira", sourceInfo: { source: "cli", path: "/other/ext.mjs" } }], active: ["jira"], re: /another extension registered this name/ },
	"not active": { all: [{ name: "jira", sourceInfo: { source: "cli", path: OWN } }], active: [], re: /not in the active tools/ },
	"extra active tool": { all: [{ name: "jira", sourceInfo: { source: "cli", path: OWN } }], active: ["jira", "bash"], re: /"bash" is active but absent/ },
};
for (const [name, m] of Object.entries(MISMATCH)) {
	test(`session start: CLI ownership mismatch (${name}) reports on stderr and exits 1`, async () => {
		const pi = await load(childDir({ "jira.cli.json": cliCfg() }), OWN);
		pi.active = m.active;
		pi.all = m.all;
		const { exits, errs } = runStartHandler(pi);
		assert.deepEqual(exits, [1]);
		assert.equal(errs[0][0], 2);
		assert.match(errs[0][1], m.re);
	});
}

function importClosure(entry) {
	const seen = new Set();
	const walk = (file) => {
		if (seen.has(file)) return;
		seen.add(file);
		const text = fs.readFileSync(file, "utf8");
		for (const m of text.matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)) {
			const next = path.resolve(path.dirname(file), m[1]);
			if (fs.existsSync(next) && fs.statSync(next).isFile()) walk(next);
		}
	};
	walk(entry);
	return [...seen];
}

test("structural: the parent extension never imports the cli template or any template module", () => {
	const closure = importClosure(SRC("index.ts"));
	assert.ok(closure.length > 5);
	assert.ok(!closure.includes(SRC("cli/template.ts")));
	assert.ok(!closure.includes(SRC("subagent-runtime.ts")));
	for (const f of closure) assert.ok(!f.startsWith(SRC("tool-templates/templates") + path.sep), f);
});

test("structural: the parent session registry never contains a CLI tool", async () => {
	const env = makeDispatchEnv("cliR", { log: true, capture: "capture.log" });
	writeAgentWithConfigs(env.root, "a", {
		tools: ["jira"],
		description: "a desc",
		raw: { "jira.cli.json": cliCfg() },
	});
	const overlay = fakePiOverlay(env);
	await withEnv(overlay, async () => {
		const api = makeFakeExtensionApi();
		const mod = await importSrc("index.ts");
		mod.default(api.pi);
		const ctx = makeFakeCtx({ cwd: env.project });
		await startSession(api.state, ctx);
		assert.ok(!("jira" in api.state.tools));
		assert.ok(Object.keys(api.state.tools).every((n) => n === "subagent" || n === "scaffold_agent"), Object.keys(api.state.tools).join());
		assert.ok(!JSON.stringify(api.state.tool.description).includes("jira-bin"));
	});
});

test("template module exposes no template contract and is not listed or resolvable as a template", () => {
	assert.ok(!reg.listTemplateNames(SRC("tool-templates/templates")).includes("cli"));
	assert.equal(typeof tpl.installCliTool, "function");
});

test("mixed agent: template override plus CLI tool registers exactly both and passes ownership", async () => {
	const own = SRC("subagent-runtime.ts");
	const res = reg.createTemplateResolver(SRC("tool-templates/templates"));
	const dir = childDir({ "write.config.json": JSON.stringify({ blockedPaths: ["src/**"] }), "jira.cli.json": cliCfg() }, "[write, jira]");
	const pi = { tools: [], handlers: [], active: [], registerTool(t) { this.tools.push(t); }, on(e, h) { this.handlers.push([e, h]); }, getActiveTools() { return this.active; }, getAllTools() { return this.all; } };
	await rt.createRuntime(res, { PI_SUBAGENT_DIR: dir }, own)(pi);
	assert.deepEqual(pi.tools.map((t) => t.name).sort(), ["jira", "write"]);
	pi.active = ["write", "jira"];
	pi.all = pi.tools.map((t) => ({ name: t.name, sourceInfo: { source: "ext", path: own } }));
	assert.deepEqual(runStartHandler(pi).exits, []);
	pi.all = [{ name: "write", sourceInfo: { source: "ext", path: own } }, { name: "jira", sourceInfo: { source: "ext", path: "/other/ext.mjs" } }];
	const bad = runStartHandler(pi);
	assert.deepEqual(bad.exits, [1]);
	assert.match(bad.errs[0][1], /"jira" is registered by \/other\/ext\.mjs/);
});

test("atomicity: one valid and one broken CLI config registers nothing", async () => {
	const pi = { registerTool() { throw new Error("must not register"); }, on() { throw new Error("must not subscribe"); } };
	const dir = childDir({ "jira.cli.json": cliCfg(), "gh.cli.json": "{" }, "[jira, gh]");
	await assert.rejects(rt.createRuntime(resolver(), { PI_SUBAGENT_DIR: dir })(pi), /gh\.cli\.json/);
});

test("a CLI name colliding with a template name at runtime load throws and registers nothing", async () => {
	const tplDir = mkTmpDir("cliR-coll-");
	fs.writeFileSync(path.join(tplDir, "jira.ts"), "export default {};\n");
	const pi = { registerTool() { throw new Error("must not register"); }, on() { throw new Error("must not subscribe"); } };
	const dir = childDir({ "jira.cli.json": cliCfg() });
	await assert.rejects(rt.createRuntime(reg.createTemplateResolver(tplDir), { PI_SUBAGENT_DIR: dir })(pi), /template/i);
});

test("a CLI name equal to a built-in (read.cli.json) throws at load and registers nothing", async () => {
	const pi = { registerTool() { throw new Error("must not register"); }, on() { throw new Error("must not subscribe"); } };
	const dir = childDir({ "read.cli.json": cliCfg() }, "[read]");
	await assert.rejects(rt.createRuntime(resolver(), { PI_SUBAGENT_DIR: dir })(pi));
});
