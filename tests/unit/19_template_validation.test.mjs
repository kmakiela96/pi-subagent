import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { FIXTURES, mkTmpDir } from "../support/paths.mjs";
import { importSrc, TEMPLATES_DIR } from "../support/src.mjs";

const reg = await importSrc("tool-templates/registry.ts");
const FIX = path.join(FIXTURES, "templates");
const tmp = mkTmpDir("tv-");
const write = (name, body) => {
	const p = path.join(tmp, name);
	fs.writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body));
	return p;
};
const { configSchema } = await import(pathToFileURL(path.join(FIX, "fixture-tool.mjs")).href);

test("valid config passes, including empty blockedPaths", () => {
	assert.deepEqual(reg.validateConfigFile(write("fixture-tool.config.json", { blockedPaths: [] }), configSchema), { blockedPaths: [] });
});

test("missing required key names file, key, shape", () => {
	const f = write("a.config.json", {});
	assert.throws(() => reg.validateConfigFile(f, configSchema), (e) => e.message.includes(f) && e.message.includes("blockedPaths") && e.message.includes("Allowed top-level keys"));
});

test("wrong type names file, key, shape", () => {
	const f = write("b.config.json", { blockedPaths: "x" });
	assert.throws(() => reg.validateConfigFile(f, configSchema), (e) => e.message.includes(f) && e.message.includes("blockedPaths") && /must be array/i.test(e.message) && e.message.includes('found "x"'));
});

test("unrecognized key names file and key", () => {
	const f = write("c.config.json", { blockedPaths: [], bogus: 1 });
	assert.throws(() => reg.validateConfigFile(f, configSchema), (e) => e.message.includes(f) && e.message.includes("bogus") && e.message.includes("Allowed top-level keys"));
});

test("unparseable JSON names file and expected shape", () => {
	const f = write("d.config.json", "{nope");
	assert.throws(() => reg.validateConfigFile(f, configSchema), (e) => e.message.includes(f) && /unparseable/.test(e.message) && /allowed top-level keys/i.test(e.message));
});

const fix = reg.createTemplateResolver(FIX);

test("name mapping and fixture template resolution", () => {
	assert.equal(reg.toolNameFromConfigFile("fixture-tool.config.json"), "fixture-tool");
	assert.equal(fix.resolveTemplatePathForConfigFile("fixture-tool.config.json"), fs.realpathSync(path.join(FIX, "fixture-tool.mjs")));
});

test("no matching template throws", () => {
	assert.throws(() => fix.resolveTemplatePathForConfigFile("nothing.config.json"), /No template for tool "nothing"/);
});

test("traversal, separator, null byte and proto names are refused", () => {
	for (const n of ["../x", "a/b", "..", "a\\b", "", "X", ".hidden", "a\0b", "__proto__"]) {
		assert.throws(() => fix.resolveTemplatePath(n), /Invalid tool name/, JSON.stringify(n));
		assert.throws(() => reg.resolveTemplatePath(n), /Invalid tool name/, JSON.stringify(n));
	}
	assert.throws(() => reg.toolNameFromConfigFile("../x.config.json"));
	assert.throws(() => reg.toolNameFromConfigFile("a/b.config.json"));
});

test("constructor name resolves to no template", () => {
	assert.throws(() => fix.resolveTemplatePath("constructor"), /No template/);
	assert.throws(() => reg.resolveTemplatePath("constructor"), /No template/);
});

test("registry module can never resolve as a template", () => {
	assert.throws(() => reg.resolveTemplatePath("registry"), /No template/);
});

test("symlinked template file is rejected", () => {
	const d = fs.mkdtempSync(path.join(tmp, "sym-"));
	fs.symlinkSync(path.join(FIX, "fixture-tool.mjs"), path.join(d, "linked.mjs"));
	assert.throws(() => reg.createTemplateResolver(d).resolveTemplatePath("linked"), /No template/);
});

test("template in an agents directory is never resolved; a package under the pi agent dir is", () => {
	const projectAgents = path.join(tmp, "repo", ".pi", "agents", "x");
	fs.mkdirSync(projectAgents, { recursive: true });
	fs.writeFileSync(path.join(projectAgents, "evil.mjs"), "export const configSchema={};export function install(){}");
	assert.throws(() => reg.createTemplateResolver(projectAgents).resolveTemplatePath("evil"), /agents directory/);
	assert.throws(() => reg.resolveTemplatePath("evil"), /No template/);
	const prev = process.env.PI_CODING_AGENT_DIR;
	const piDir = path.join(tmp, "custom-agent");
	const userAgents = path.join(piDir, "agents", "x");
	const pkg = path.join(piDir, "npm", "node_modules", "pkg", "templates");
	for (const d of [userAgents, pkg]) {
		fs.mkdirSync(d, { recursive: true });
		fs.writeFileSync(path.join(d, "evil.mjs"), "export const configSchema={};export function install(){}");
	}
	process.env.PI_CODING_AGENT_DIR = piDir;
	try {
		assert.throws(() => reg.createTemplateResolver(userAgents).resolveTemplatePath("evil"), /agents directory/);
		assert.equal(reg.createTemplateResolver(pkg).resolveTemplatePath("evil"), fs.realpathSync(path.join(pkg, "evil.mjs")));
	} finally {
		if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prev;
	}
});

test("default templates dir is the templates subdirectory", () => {
	assert.equal(reg.DEFAULT_TEMPLATES_DIR, TEMPLATES_DIR);
});

test("contract rejects open, nested-open, non-object schema and missing install", () => {
	const closed = { type: "object", properties: {}, additionalProperties: false };
	const install = () => {};
	assert.equal(reg.assertTemplateContract({ configSchema: closed, install, capability: "write" }).install, install);
	assert.throws(() => reg.assertTemplateContract({ configSchema: { type: "object", properties: {} }, install, capability: "write" }), /additionalProperties/);
	const nested = { type: "object", properties: { a: { type: "object", properties: {} } }, additionalProperties: false };
	assert.throws(() => reg.assertTemplateContract({ configSchema: nested, install, capability: "write" }), /\.a/);
	assert.throws(() => reg.assertTemplateContract({ configSchema: { type: "string" }, install, capability: "write" }), /object schema/);
	assert.throws(() => reg.assertTemplateContract({ configSchema: closed, capability: "write" }), /install/);
	assert.throws(() => reg.assertTemplateContract({ configSchema: closed, install }), /capability/);
	assert.throws(() => reg.assertTemplateContract({ configSchema: closed, install, capability: "teleport" }), /capability must be one of/);
	assert.ok(new reg.NoTemplateError("x") instanceof Error);
});

test("contract rejects a template declaring capability exec", () => {
	const closed = { type: "object", properties: {}, additionalProperties: false };
	assert.throws(() => reg.assertTemplateContract({ configSchema: closed, install: () => {}, capability: "exec" }), /capability must be one of/);
});

test("shared load+validate path applies the contract and config validation", async () => {
	const ok = write("fixture-tool.config.json", { blockedPaths: ["a"] });
	const r = await reg.loadTemplateAndValidateConfig(ok, fix);
	assert.deepEqual(r.config, { blockedPaths: ["a"] });
	const d = fs.mkdtempSync(path.join(tmp, "open-"));
	fs.writeFileSync(path.join(d, "open-tool.mjs"), "export const configSchema={type:'object',properties:{}};export function install(){}");
	const cfg = write("open-tool.config.json", {});
	await assert.rejects(reg.loadTemplateAndValidateConfig(cfg, reg.createTemplateResolver(d)), /additionalProperties/);
});

test("error messages are deduplicated and readable", () => {
	const f = write("e.config.json", { blockedPaths: [], bogus: 1 });
	try { reg.validateConfigFile(f, configSchema); assert.fail(); } catch (e) {
		assert.ok(!/schema is false/i.test(e.message), e.message);
	}
	const g = write("g.config.json", {});
	assert.throws(() => reg.validateConfigFile(g, configSchema), /missing required key "blockedPaths"/);
});

test("blockedPath suggests blockedPaths; a far key gets no suggestion", () => {
	const f = write("dym.config.json", { blockedPath: [] });
	assert.throws(() => reg.validateConfigFile(f, configSchema), (e) => e.message.includes('unrecognized key "blockedPath"') && e.message.includes('did you mean "blockedPaths"'));
	const g = write("far.config.json", { blockedPaths: [], zzzzzz: 1 });
	assert.throws(() => reg.validateConfigFile(g, configSchema), (e) => e.message.includes('unrecognized key "zzzzzz"') && !e.message.includes("did you mean"));
});
