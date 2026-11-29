import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRuntime, findUnconfirmed, findUnlistedActive } from "../../extensions/subagent/subagent-runtime.ts";
import { createTemplateResolver } from "../../extensions/subagent/tool-templates/registry.ts";
import { mkTmpDir } from "../support/paths.ts";
import { RUNTIME } from "../support/src.ts";
import { invalidJson, materializeAgent, type RawJson, type WriteTemplateConfig } from "../support/agents.ts";
import { asExtensionApi, makeFakeExtensionApi, type FakePi, type SessionStartHandler } from "../support/unit-harness.ts";

const CALLS_KEY = "__rtCalls";

function resetCalls(): void {
	Reflect.set(globalThis, CALLS_KEY, []);
}

function calls(): readonly string[] {
	const v: unknown = Reflect.get(globalThis, CALLS_KEY);
	assert.ok(Array.isArray(v) && v.every((x): x is string => typeof x === "string"), "spy call log is a string array");
	return v;
}

function spyTemplates(): string {
	const dir = mkTmpDir("rt-tpl-");
	const body = `export const configSchema = { type: "object", properties: { blockedPaths: { type: "array", items: { type: "string" } } }, required: ["blockedPaths"], additionalProperties: false };
export const capability = "write";
export function install(pi, cfg, p) { (globalThis.__rtCalls ??= []).push(p); pi.registerTool({ name: "write" }); }
`;
	fs.writeFileSync(path.join(dir, "write.mjs"), body);
	return dir;
}

type ToolConfigs = Readonly<Record<string, WriteTemplateConfig | RawJson>>;

interface MkAgentOptions {
	readonly tools?: string;
	readonly configs?: ToolConfigs;
	readonly raw?: Readonly<Record<string, string>>;
}

const DEFAULT_CONFIGS = { write: { blockedPaths: ["src/**"] } } as const satisfies ToolConfigs;

function mkAgent({ tools = "[write]", configs = DEFAULT_CONFIGS, raw = {} }: MkAgentOptions = {}): string {
	const { dir } = materializeAgent(mkTmpDir("rt-agent-"), "a", {
		frontmatter: `name: a\ndescription: d\ntools: ${tools}`,
		body: "body",
		toolJson: configs,
		rawToolFiles: Object.fromEntries(Object.entries(raw).map(([n, c]) => [`${n}.config.json`, c])),
	});
	fs.mkdirSync(path.join(dir, "tools"), { recursive: true });
	return dir;
}

async function load(env: NodeJS.ProcessEnv, templatesDir = spyTemplates()): Promise<{ readonly events: readonly string[] }> {
	resetCalls();
	const fake = makeFakeExtensionApi();
	const events: string[] = [];
	const pi: FakePi = {
		...fake.pi,
		on: (event: string, handler: SessionStartHandler) => {
			events.push(event);
			return fake.pi.on(event, handler);
		},
	};
	const factory = createRuntime(createTemplateResolver(templatesDir), env);
	await factory(asExtensionApi(pi));
	return { events };
}

const failing = async (env: NodeJS.ProcessEnv, re: RegExp): Promise<void> => {
	await assert.rejects(load(env), re);
	assert.deepEqual(calls(), [], "install must not run");
};

test("valid agent dir: installs once and registers session_start", async () => {
	const dir = mkAgent();
	const pi = await load({ PI_SUBAGENT_DIR: dir });
	assert.equal(calls().length, 1);
	assert.equal(calls()[0], path.join(dir, "tools", "write.config.json"));
	assert.deepEqual(pi.events, ["session_start"]);
});

test("missing required key throws before install", async () => {
	await failing({ PI_SUBAGENT_DIR: mkAgent({ configs: { write: invalidJson({}) } }) }, /write\.config\.json.*blockedPaths.*Allowed top-level keys/s);
});

test("typo'd key blockedPath throws before install, even with a good sibling", async () => {
	const tpl = spyTemplates();
	fs.copyFileSync(path.join(tpl, "write.mjs"), path.join(tpl, "grep.mjs"));
	const dir = mkAgent({ tools: "[grep, write]", configs: { grep: { blockedPaths: ["a"] }, write: invalidJson({ blockedPath: ["src/**"] }) } });
	resetCalls();
	await assert.rejects(load({ PI_SUBAGENT_DIR: dir }, tpl), /write\.config\.json.*(blockedPath|unrecognized).*did you mean "blockedPaths".*Allowed top-level keys/s);
	assert.deepEqual(calls(), [], "install spy not called for the good sibling");
});

test("relative PI_SUBAGENT_DIR throws", async () => {
	await failing({ PI_SUBAGENT_DIR: "relative/dir" }, /not an absolute path/);
});

test("stray entries in tools/ throw before install", async () => {
	const mk = (): string => mkAgent();
	let d = mk();
	fs.writeFileSync(path.join(d, "tools", "write.conf.json"), "{}");
	await failing({ PI_SUBAGENT_DIR: d }, /unexpected entry.*write\.conf\.json/);
	d = mk();
	fs.mkdirSync(path.join(d, "tools", "sub.config.json"));
	await failing({ PI_SUBAGENT_DIR: d }, /unexpected entry.*sub\.config\.json/);
	d = mk();
	fs.writeFileSync(path.join(d, "tools", "README.md"), "x");
	await failing({ PI_SUBAGENT_DIR: d }, /unexpected entry.*README\.md/);
});

test("unparseable JSON throws before install", async () => {
	await failing({ PI_SUBAGENT_DIR: mkAgent({ configs: {}, raw: { write: "{nope" } }) }, /write\.config\.json.*unparseable JSON/s);
});

test("no matching template throws before install", async () => {
	const dir = mkAgent({ tools: "[write, bash]", configs: { write: { blockedPaths: [] }, bash: invalidJson({ x: 1 }) } });
	await failing({ PI_SUBAGENT_DIR: dir }, /No template for tool "bash"/);
});

test("bad second config prevents install of the valid first", async () => {
	const tpl = spyTemplates();
	fs.copyFileSync(path.join(tpl, "write.mjs"), path.join(tpl, "grep.mjs"));
	const dir = mkAgent({ tools: "[grep, write]", configs: { grep: { blockedPaths: [] }, write: invalidJson({ nope: 1 }) } });
	resetCalls();
	await assert.rejects(load({ PI_SUBAGENT_DIR: dir }, tpl), /write\.config\.json/);
	assert.deepEqual(calls(), []);
});

test("config for tool absent from tools list throws before install", async () => {
	await failing({ PI_SUBAGENT_DIR: mkAgent({ tools: "[read]" }) }, /write\.config\.json.*absent from the tools: list/s);
});

test("tools list accepted as comma string", async () => {
	await load({ PI_SUBAGENT_DIR: mkAgent({ tools: "read, write" }) });
	assert.equal(calls().length, 1);
});

test("missing env var, nonexistent dir, file, and dir without configs all throw", async () => {
	await failing({}, /PI_SUBAGENT_DIR is not set/);
	await failing({ PI_SUBAGENT_DIR: "/nonexistent/zzz" }, /not readable/);
	const f = path.join(mkTmpDir("rt-f-"), "file");
	fs.writeFileSync(f, "x");
	await failing({ PI_SUBAGENT_DIR: f }, /not a directory/);
	await failing({ PI_SUBAGENT_DIR: mkAgent({ configs: {} }) }, /no <tool>\.config\.json or <tool>\.cli\.json files/);
	await failing({ PI_SUBAGENT_DIR: mkTmpDir("rt-empty-") }, /cannot list/);
});

test("findUnconfirmed: ownership, builtin, absence, inactive", () => {
	const own = RUNTIME;
	const mk = (source: string, p: string) => ({ name: "write", sourceInfo: { source, path: p } });
	assert.equal(findUnconfirmed([mk("cli", own)], ["write"], own, ["write"]).length, 0);
	const link = path.join(mkTmpDir("rt-link-"), "rt.ts");
	fs.symlinkSync(own, link);
	assert.equal(findUnconfirmed([mk("cli", link)], ["write"], own, ["write"]).length, 0);
	assert.match(findUnconfirmed([mk("cli", "/other/ext.ts")], ["write"], own, ["write"])[0], /not by this runtime/);
	assert.match(findUnconfirmed([mk("builtin", "builtin:write")], ["write"], own, ["write"])[0], /built-in/);
	assert.match(findUnconfirmed([], ["write"], own, ["write"])[0], /not registered/);
	assert.match(findUnconfirmed([mk("cli", own)], ["write"], own, [])[0], /not in the active tools/);
});

test("findUnlistedActive flags active tools absent from tools:, e.g. an auto-activated tool_search", () => {
	assert.deepEqual(findUnlistedActive(["read", "write"], ["read", "write"]), []);
	const problems = findUnlistedActive(["read", "write", "tool_search", "codemode"], ["read", "write"]);
	assert.equal(problems.length, 2);
	assert.match(problems[0], /tool_search/);
	assert.match(problems[1], /codemode/);
});
