import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Static } from "typebox";
import {
	assertTemplateContract,
	createTemplateResolver,
	DEFAULT_TEMPLATES_DIR,
	loadTemplateAndValidateConfig,
	NoTemplateError,
	resolveTemplatePath,
	toolNameFromConfigFile,
	validateConfigFile,
} from "../../extensions/subagent/tool-templates/registry.ts";
import { configSchema } from "../fixtures/templates/fixture-tool.mjs";
import { FIXTURES, mkTmpDir } from "../support/paths.ts";
import { TEMPLATES_DIR } from "../support/src.ts";
import { applyEnv } from "../support/dispatch-harness.ts";
import { invalidJson, isRawJson, type RawJson } from "../support/agents.ts";

type FixtureConfig = Static<typeof configSchema>;
type ConfigBody = FixtureConfig | RawJson | string;

const FIX = path.join(FIXTURES, "templates");
const tmp = mkTmpDir("tv-");
const write = (name: string, body: ConfigBody): string => {
	const p = path.join(tmp, name);
	const text = typeof body === "string" ? body : JSON.stringify(isRawJson(body) ? body.value : body);
	fs.writeFileSync(p, text);
	return p;
};

const messageSatisfies =
	(check: (message: string) => boolean) =>
	(e: unknown): boolean => {
		assert.ok(e instanceof Error, "expected an Error");
		return check(e.message);
	};

test("valid config passes, including empty blockedPaths", () => {
	assert.deepEqual(validateConfigFile(write("fixture-tool.config.json", { blockedPaths: [] }), configSchema), { blockedPaths: [] });
});

test("missing required key names file, key, shape", () => {
	const f = write("a.config.json", invalidJson({}));
	assert.throws(() => validateConfigFile(f, configSchema), messageSatisfies((m) => m.includes(f) && m.includes("blockedPaths") && m.includes("Allowed top-level keys")));
});

test("wrong type names file, key, shape", () => {
	const f = write("b.config.json", invalidJson({ blockedPaths: "x" }));
	assert.throws(() => validateConfigFile(f, configSchema), messageSatisfies((m) => m.includes(f) && m.includes("blockedPaths") && /must be array/i.test(m) && m.includes('found "x"')));
});

test("unrecognized key names file and key", () => {
	const f = write("c.config.json", invalidJson({ blockedPaths: [], bogus: 1 }));
	assert.throws(() => validateConfigFile(f, configSchema), messageSatisfies((m) => m.includes(f) && m.includes("bogus") && m.includes("Allowed top-level keys")));
});

test("unparseable JSON names file and expected shape", () => {
	const f = write("d.config.json", "{nope");
	assert.throws(() => validateConfigFile(f, configSchema), messageSatisfies((m) => m.includes(f) && /unparseable/.test(m) && /allowed top-level keys/i.test(m)));
});

const fix = createTemplateResolver(FIX);

test("name mapping and fixture template resolution", () => {
	assert.equal(toolNameFromConfigFile("fixture-tool.config.json"), "fixture-tool");
	assert.equal(fix.resolveTemplatePathForConfigFile("fixture-tool.config.json"), fs.realpathSync(path.join(FIX, "fixture-tool.mjs")));
});

test("no matching template throws", () => {
	assert.throws(() => fix.resolveTemplatePathForConfigFile("nothing.config.json"), /No template for tool "nothing"/);
});

test("traversal, separator, null byte and proto names are refused", () => {
	for (const n of ["../x", "a/b", "..", "a\\b", "", "X", ".hidden", "a\0b", "__proto__"]) {
		assert.throws(() => fix.resolveTemplatePath(n), /Invalid tool name/, JSON.stringify(n));
		assert.throws(() => resolveTemplatePath(n), /Invalid tool name/, JSON.stringify(n));
	}
	assert.throws(() => toolNameFromConfigFile("../x.config.json"));
	assert.throws(() => toolNameFromConfigFile("a/b.config.json"));
});

test("constructor name resolves to no template", () => {
	assert.throws(() => fix.resolveTemplatePath("constructor"), /No template/);
	assert.throws(() => resolveTemplatePath("constructor"), /No template/);
});

test("registry module can never resolve as a template", () => {
	assert.throws(() => resolveTemplatePath("registry"), /No template/);
});

test("symlinked template file is rejected", () => {
	const d = fs.mkdtempSync(path.join(tmp, "sym-"));
	fs.symlinkSync(path.join(FIX, "fixture-tool.mjs"), path.join(d, "linked.mjs"));
	assert.throws(() => createTemplateResolver(d).resolveTemplatePath("linked"), /No template/);
});

test("template in an agents directory is never resolved; a package under the pi agent dir is", () => {
	const projectAgents = path.join(tmp, "repo", ".pi", "agents", "x");
	fs.mkdirSync(projectAgents, { recursive: true });
	fs.writeFileSync(path.join(projectAgents, "evil.mjs"), "export const configSchema={};export function install(){}");
	assert.throws(() => createTemplateResolver(projectAgents).resolveTemplatePath("evil"), /agents directory/);
	assert.throws(() => resolveTemplatePath("evil"), /No template/);
	const piDir = path.join(tmp, "custom-agent");
	const userAgents = path.join(piDir, "agents", "x");
	const pkg = path.join(piDir, "npm", "node_modules", "pkg", "templates");
	for (const d of [userAgents, pkg]) {
		fs.mkdirSync(d, { recursive: true });
		fs.writeFileSync(path.join(d, "evil.mjs"), "export const configSchema={};export function install(){}");
	}
	const restore = applyEnv({ PI_CODING_AGENT_DIR: piDir });
	try {
		assert.throws(() => createTemplateResolver(userAgents).resolveTemplatePath("evil"), /agents directory/);
		assert.equal(createTemplateResolver(pkg).resolveTemplatePath("evil"), fs.realpathSync(path.join(pkg, "evil.mjs")));
	} finally {
		restore();
	}
});

test("default templates dir is the templates subdirectory", () => {
	assert.equal(DEFAULT_TEMPLATES_DIR, TEMPLATES_DIR);
});

test("contract rejects open, nested-open, non-object schema and missing install", () => {
	const closed = { type: "object", properties: {}, additionalProperties: false };
	const install = (): void => {};
	assert.equal(assertTemplateContract({ configSchema: closed, install, capability: "write" }).install, install);
	assert.throws(() => assertTemplateContract({ configSchema: { type: "object", properties: {} }, install, capability: "write" }), /additionalProperties/);
	const nested = { type: "object", properties: { a: { type: "object", properties: {} } }, additionalProperties: false };
	assert.throws(() => assertTemplateContract({ configSchema: nested, install, capability: "write" }), /\.a/);
	assert.throws(() => assertTemplateContract({ configSchema: { type: "string" }, install, capability: "write" }), /object schema/);
	assert.throws(() => assertTemplateContract({ configSchema: closed, capability: "write" }), /install/);
	assert.throws(() => assertTemplateContract({ configSchema: closed, install }), /capability/);
	assert.throws(() => assertTemplateContract({ configSchema: closed, install, capability: "teleport" }), /capability must be one of/);
	assert.ok(new NoTemplateError("x") instanceof Error);
});

test("contract rejects a template declaring capability exec", () => {
	const closed = { type: "object", properties: {}, additionalProperties: false };
	assert.throws(() => assertTemplateContract({ configSchema: closed, install: () => {}, capability: "exec" }), /capability must be one of/);
});

test("shared load+validate path applies the contract and config validation", async () => {
	const ok = write("fixture-tool.config.json", { blockedPaths: ["a"] });
	const r = await loadTemplateAndValidateConfig(ok, fix);
	assert.deepEqual(r.config, { blockedPaths: ["a"] });
	const d = fs.mkdtempSync(path.join(tmp, "open-"));
	fs.writeFileSync(path.join(d, "open-tool.mjs"), "export const configSchema={type:'object',properties:{}};export function install(){}");
	const cfg = write("open-tool.config.json", invalidJson({}));
	await assert.rejects(loadTemplateAndValidateConfig(cfg, createTemplateResolver(d)), /additionalProperties/);
});

test("error messages are deduplicated and readable", () => {
	const f = write("e.config.json", invalidJson({ blockedPaths: [], bogus: 1 }));
	try {
		validateConfigFile(f, configSchema);
		assert.fail();
	} catch (e) {
		assert.ok(e instanceof Error, "expected an Error");
		assert.ok(!/schema is false/i.test(e.message), e.message);
	}
	const g = write("g.config.json", invalidJson({}));
	assert.throws(() => validateConfigFile(g, configSchema), /missing required key "blockedPaths"/);
});

test("blockedPath suggests blockedPaths; a far key gets no suggestion", () => {
	const f = write("dym.config.json", invalidJson({ blockedPath: [] }));
	assert.throws(() => validateConfigFile(f, configSchema), messageSatisfies((m) => m.includes('unrecognized key "blockedPath"') && m.includes('did you mean "blockedPaths"')));
	const g = write("far.config.json", invalidJson({ blockedPaths: [], zzzzzz: 1 }));
	assert.throws(() => validateConfigFile(g, configSchema), messageSatisfies((m) => m.includes('unrecognized key "zzzzzz"') && !m.includes("did you mean")));
});
