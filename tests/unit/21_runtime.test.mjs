import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTmpDir } from "../support/helpers.mjs";
import { RUNTIME, importSrc } from "../support/src.mjs";

const rt = await importSrc("subagent-runtime.ts");
const reg = await importSrc("tool-templates/registry.ts");

function spyTemplates() {
	const dir = mkTmpDir("rt-tpl-");
	const body = `export const configSchema = { type: "object", properties: { blockedPaths: { type: "array", items: { type: "string" } } }, required: ["blockedPaths"], additionalProperties: false };
export const capability = "write";
export function install(pi, cfg, p) { (globalThis.__rtCalls ??= []).push(p); pi.registerTool({ name: "write" }); }
`;
	fs.writeFileSync(path.join(dir, "write.mjs"), body);
	return dir;
}

function mkAgent({ tools = "[write]", configs = { write: { blockedPaths: ["src/**"] } }, raw = {} } = {}) {
	const dir = mkTmpDir("rt-agent-");
	fs.writeFileSync(path.join(dir, "AGENT.md"), `---\nname: a\ndescription: d\ntools: ${tools}\n---\nbody\n`);
	fs.mkdirSync(path.join(dir, "tools"));
	for (const [n, c] of Object.entries(configs)) fs.writeFileSync(path.join(dir, "tools", `${n}.config.json`), JSON.stringify(c));
	for (const [n, c] of Object.entries(raw)) fs.writeFileSync(path.join(dir, "tools", `${n}.config.json`), c);
	return dir;
}

async function load(env, templatesDir = spyTemplates()) {
	globalThis.__rtCalls = [];
	const pi = { tools: [], handlers: [], registerTool(t) { this.tools.push(t); }, on(e, h) { this.handlers.push([e, h]); } };
	const factory = rt.createRuntime(reg.createTemplateResolver(templatesDir), env);
	await factory(pi);
	return pi;
}

const failing = async (env, re) => {
	await assert.rejects(load(env), re);
	assert.deepEqual(globalThis.__rtCalls, [], "install must not run");
};

test("valid agent dir: installs once and registers session_start", async () => {
	const dir = mkAgent();
	const pi = await load({ PI_SUBAGENT_DIR: dir });
	assert.equal(globalThis.__rtCalls.length, 1);
	assert.equal(globalThis.__rtCalls[0], path.join(dir, "tools", "write.config.json"));
	assert.deepEqual(pi.handlers.map((h) => h[0]), ["session_start"]);
});

test("missing required key throws before install", async () => {
	await failing({ PI_SUBAGENT_DIR: mkAgent({ configs: { write: {} } }) }, /write\.config\.json.*blockedPaths.*Allowed top-level keys/s);
});

test("typo'd key blockedPath throws before install, even with a good sibling", async () => {
	const tpl = spyTemplates();
	fs.copyFileSync(path.join(tpl, "write.mjs"), path.join(tpl, "grep.mjs"));
	const dir = mkAgent({ tools: "[grep, write]", configs: { grep: { blockedPaths: ["a"] }, write: { blockedPath: ["src/**"] } } });
	globalThis.__rtCalls = [];
	await assert.rejects(load({ PI_SUBAGENT_DIR: dir }, tpl), /write\.config\.json.*(blockedPath|unrecognized).*did you mean "blockedPaths".*Allowed top-level keys/s);
	assert.deepEqual(globalThis.__rtCalls, [], "install spy not called for the good sibling");
});

test("relative PI_SUBAGENT_DIR throws", async () => {
	await failing({ PI_SUBAGENT_DIR: "relative/dir" }, /not an absolute path/);
});

test("stray entries in tools/ throw before install", async () => {
	const mk = () => mkAgent();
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
	const dir = mkAgent({ tools: "[write, bash]", configs: { write: { blockedPaths: [] }, bash: { x: 1 } } });
	await failing({ PI_SUBAGENT_DIR: dir }, /No template for tool "bash"/);
});

test("bad second config prevents install of the valid first", async () => {
	const tpl = spyTemplates();
	fs.copyFileSync(path.join(tpl, "write.mjs"), path.join(tpl, "grep.mjs"));
	const dir = mkAgent({ tools: "[grep, write]", configs: { grep: { blockedPaths: [] }, write: { nope: 1 } } });
	globalThis.__rtCalls = [];
	await assert.rejects(load({ PI_SUBAGENT_DIR: dir }, tpl), /write\.config\.json/);
	assert.deepEqual(globalThis.__rtCalls, []);
});

test("config for tool absent from tools list throws before install", async () => {
	await failing({ PI_SUBAGENT_DIR: mkAgent({ tools: "[read]" }) }, /write\.config\.json.*absent from the tools: list/s);
});

test("tools list accepted as comma string", async () => {
	await load({ PI_SUBAGENT_DIR: mkAgent({ tools: "read, write" }) });
	assert.equal(globalThis.__rtCalls.length, 1);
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
	const mk = (source, p) => ({ name: "write", sourceInfo: { source, path: p } });
	assert.equal(rt.findUnconfirmed([mk("cli", own)], ["write"], own, ["write"]).length, 0);
	const link = path.join(mkTmpDir("rt-link-"), "rt.ts");
	fs.symlinkSync(own, link);
	assert.equal(rt.findUnconfirmed([mk("cli", link)], ["write"], own, ["write"]).length, 0);
	assert.match(rt.findUnconfirmed([mk("cli", "/other/ext.ts")], ["write"], own, ["write"])[0], /not by this runtime/);
	assert.match(rt.findUnconfirmed([mk("builtin", "builtin:write")], ["write"], own, ["write"])[0], /built-in/);
	assert.match(rt.findUnconfirmed([], ["write"], own, ["write"])[0], /not registered/);
	assert.match(rt.findUnconfirmed([mk("cli", own)], ["write"], own, [])[0], /not in the active tools/);
});

test("findUnlistedActive flags active tools absent from tools:, e.g. an auto-activated tool_search", () => {
	assert.deepEqual(rt.findUnlistedActive(["read", "write"], ["read", "write"]), []);
	const problems = rt.findUnlistedActive(["read", "write", "tool_search", "codemode"], ["read", "write"]);
	assert.equal(problems.length, 2);
	assert.match(problems[0], /tool_search/);
	assert.match(problems[1], /codemode/);
});
