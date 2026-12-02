import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import fsDefault from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { scaffoldAgent as rawScaffold } from "../../extensions/subagent/scaffold/scaffold.ts";
import { discoverAgents } from "../../extensions/subagent/agents/discovery.ts";
import { validateAgentToolConfigs } from "../../extensions/subagent/agents/validation.ts";
import { mkTmpDir, type AbsDir } from "../support/paths.ts";
import type { WriteTemplateConfig } from "../support/agents.ts";
import type { ScaffoldContext, ScaffoldInput, ScaffoldResult } from "../support/types.ts";

const { parseFrontmatter } = await import("@earendil-works/pi-coding-agent");

type Refused = Extract<ScaffoldResult, { ok: false }>;
type Scaffolded = Extract<ScaffoldResult, { ok: true }>;

function assertOk(r: ScaffoldResult, message?: string): asserts r is Scaffolded {
	if (message === undefined) assert.equal(r.ok, true);
	else assert.equal(r.ok, true, message);
}

function assertRefused(r: ScaffoldResult, message?: string): asserts r is Refused {
	if (message === undefined) assert.equal(r.ok, false);
	else assert.equal(r.ok, false, message);
}

interface ScaffoldPaths {
	readonly root: AbsDir;
	readonly userAgentsDir: string;
	readonly projectAgentsDir: string;
}

type ScaffoldRequest = Partial<ScaffoldInput> &
	ScaffoldPaths &
	Pick<ScaffoldContext, "projectRoot" | "resolver" | "knownExtensionTools">;

function env(): ScaffoldPaths {
	const root = mkTmpDir("scaf-");
	const userAgentsDir = path.join(root, "user", "agents");
	const projectAgentsDir = path.join(root, "proj", ".pi", "agents");
	return { root, userAgentsDir, projectAgentsDir };
}

function snapshot(dir: string): string[] {
	const out: string[] = [];
	const walk = (d: string): void => {
		for (const e of fs.readdirSync(d, { withFileTypes: true })) {
			const full = path.join(d, e.name);
			if (e.isDirectory()) {
				out.push(full + "/");
				walk(full);
			} else out.push(full + ":" + fs.readFileSync(full, "utf-8"));
		}
	};
	walk(dir);
	return out.sort();
}

function scaffoldAgent(req: ScaffoldRequest): Promise<ScaffoldResult> {
	const { userAgentsDir, projectAgentsDir, projectRoot, resolver, knownExtensionTools, root: _root, ...rest } = req;
	const input: ScaffoldInput = { name: "", scope: "user", description: "", tools: [], extensions: [], skills: [], templateConfigs: {}, ...rest };
	return rawScaffold(input, { userAgentsDir, projectAgentsDir, projectRoot, resolver, knownExtensionTools });
}

function malformedInput(fields: Readonly<Record<string, unknown>>): ScaffoldInput {
	return Object.assign({ name: "", scope: "user", description: "", tools: [], extensions: [], skills: [], templateConfigs: {} } satisfies ScaffoldInput, fields);
}

interface MalformedCase {
	readonly malformed: Readonly<Record<string, unknown>>;
}

function scaffoldMalformed({ userAgentsDir, projectAgentsDir }: ScaffoldPaths, fields: MalformedCase["malformed"]): Promise<ScaffoldResult> {
	const input = malformedInput({ ...base, ...fields });
	return rawScaffold(input, { userAgentsDir, projectAgentsDir });
}

const base = { name: "qa", scope: "user", description: "Reviews things" } as const satisfies Partial<ScaffoldInput>;

test("refused requests leave filesystem unchanged", async () => {
	const e = env();
	fs.mkdirSync(e.userAgentsDir, { recursive: true });
	const before = snapshot(e.root);
	const w = { write: { blockedPaths: ["src/**"] } } as const satisfies Record<string, WriteTemplateConfig>;
	const cases: readonly (Partial<ScaffoldInput> | MalformedCase)[] = [
		{ name: "../evil", tools: ["read"] },
		{ name: "Bad Name", tools: ["read"] },
		{ description: "  ", tools: ["read"] },
		{ malformed: { tools: "read" } },
		{ tools: ["write", "bash"], templateConfigs: w },
		{ tools: ["write", "edit"], templateConfigs: w },
		{ tools: ["write"], templateConfigs: { write: { blockedPaths: ["x"], extra: 1 } } },
		{ tools: ["write"], templateConfigs: { write: { blockedPath: ["x"] } } },
		{ tools: ["read"], templateConfigs: w },
		{ tools: ["write", "Bad Tool"] },
		{ tools: ["read", "../x"] },
		{ tools: ["write"], templateConfigs: { ...w, nonexistent: {} } },
		{ tools: ["write", "mystery_tool"], templateConfigs: w },
		{ tools: ["write"], templateConfigs: { write: { blockedPaths: ["./"] } } },
		{ tools: ["write"], templateConfigs: { write: { blockedPaths: ["src/./x"] } } },
		{ tools: ["write"], templateConfigs: { write: { blockedPaths: ["src//x"] } } },
	];
	for (const c of cases) {
		const label = JSON.stringify("malformed" in c ? c.malformed : c);
		const r = "malformed" in c ? await scaffoldMalformed(e, c.malformed) : await scaffoldAgent({ ...base, ...e, ...c });
		assertRefused(r, label);
		assert.ok(r.errors.length > 0);
		assert.deepEqual(snapshot(e.root), before, label);
	}
	const conflict = await scaffoldAgent({ ...base, ...e, tools: ["write", "bash"], templateConfigs: w });
	assertRefused(conflict);
	assert.match(conflict.errors.join("\n"), /"bash".*"write"/s);
	assert.match(conflict.errors.join("\n"), /Ways forward/);
});

test("scaffold refuses ck_index with a restricted tool regardless of paths, allows it unrestricted", async () => {
	const e = env();
	for (const blockedPaths of [["src/**"], [".ck/**"], []]) {
		const r = await scaffoldAgent({ ...base, ...e, tools: ["write", "ck_index"], templateConfigs: { write: { blockedPaths } } });
		assertRefused(r);
		assert.match(r.errors.join("\n"), /"ck_index"/);
		assert.equal(fs.existsSync(path.join(e.userAgentsDir, "qa")), false);
		assert.equal(fs.existsSync(path.join(e.userAgentsDir, "qa.md")), false);
		assert.equal(fs.existsSync(e.userAgentsDir), false);
	}
	const sem = await scaffoldAgent({ ...base, ...e, name: "sem", tools: ["write", "ck_semantic", "ck_hybrid"], extensions: ["ck-pi-extension"], knownExtensionTools: { "ck-pi-extension": ["ck_semantic", "ck_hybrid"] }, templateConfigs: { write: { blockedPaths: ["src/**"] } } });
	assertOk(sem, JSON.stringify(sem));
	const free = await scaffoldAgent({ ...base, ...e, name: "free", tools: ["read", "ck_index"] });
	assertOk(free, JSON.stringify(free));
});

test("valid request creates agent passing discovery and dispatch validation", async () => {
	const e = env();
	const r = await scaffoldAgent({
		...base,
		...e,
		model: "some/model",
		tools: ["read", "write", "grep"],
		skills: ["s1"],
		extensions: ["ext-a"],
		templateConfigs: { write: { blockedPaths: ["src/**"] } },
	});
	assertOk(r, JSON.stringify(r));
	const dir = path.join(e.userAgentsDir, "qa");
	assert.deepEqual(r.paths.sort(), [path.join(dir, "AGENT.md"), path.join(dir, "tools", "write.config.json")].sort());
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "tools", "write.config.json"), "utf-8")), { blockedPaths: ["src/**"] });
	assert.deepEqual(fs.readdirSync(e.userAgentsDir), ["qa"]);
	const found = discoverAgents(e.root, "user", path.dirname(e.userAgentsDir));
	assert.deepEqual(found.diagnostics, []);
	const agent = found.agents.find((a) => a.name === "qa");
	assert.ok(agent);
	assert.deepEqual(agent.tools, ["read", "write", "grep"]);
	assert.deepEqual(agent.skills, ["s1"]);
	assert.deepEqual(agent.extensions, ["ext-a"]);
	assert.equal(agent.model, "some/model");
	assert.equal(agent.description, "Reviews things");
	assert.deepEqual(agent.toolConfigs, ["write"]);
	assert.deepEqual(await validateAgentToolConfigs(agent, { maxDepth: 1 }), []);
});

test("project scope writes under the project agents dir", async () => {
	const e = env();
	const r = await scaffoldAgent({ ...base, ...e, scope: "project", tools: ["read"] });
	assertOk(r);
	assert.ok(fs.existsSync(path.join(e.projectAgentsDir, "qa", "AGENT.md")));
	assert.equal(fs.existsSync(e.userAgentsDir), false);
});

test("re-run without force fails untouched; force replaces", async () => {
	const e = env();
	const req = { ...base, ...e, tools: ["read", "write"], templateConfigs: { write: { blockedPaths: ["a"] } } };
	assert.equal((await scaffoldAgent(req)).ok, true);
	const dir = path.join(e.userAgentsDir, "qa");
	fs.appendFileSync(path.join(dir, "AGENT.md"), "\nHAND EDIT\n");
	fs.writeFileSync(path.join(dir, "extra.txt"), "x");
	const before = snapshot(e.root);
	const r = await scaffoldAgent(req);
	assertRefused(r);
	assert.match(r.errors[0], /already exists.*force/s);
	assert.deepEqual(snapshot(e.root), before);
	const f = await scaffoldAgent({ ...req, force: true, tools: ["read"], templateConfigs: {} });
	assertOk(f);
	assert.equal(fs.readFileSync(path.join(dir, "AGENT.md"), "utf-8").includes("HAND EDIT"), false);
	assert.equal(fs.existsSync(path.join(dir, "extra.txt")), false);
	assert.equal(fs.existsSync(path.join(dir, "tools")), false);
	assert.deepEqual(fs.readdirSync(e.userAgentsDir), ["qa"]);
});

test("system prompt body preserved verbatim", async () => {
	const e = env();
	const prompt = "You are QA.\n\n  - indented: yes\n---\nlast line\n";
	const r = await scaffoldAgent({ ...base, ...e, tools: ["read"], systemPrompt: prompt });
	assertOk(r);
	const content = fs.readFileSync(path.join(e.userAgentsDir, "qa", "AGENT.md"), "utf-8");
	assert.ok(content.endsWith(prompt));
	assert.equal(parseFrontmatter(content).body.trim(), prompt.trim());
});

test("read-only agent writes only AGENT.md", async () => {
	const e = env();
	const r = await scaffoldAgent({ ...base, ...e, tools: ["read", "grep"] });
	assertOk(r);
	assert.deepEqual(fs.readdirSync(path.join(e.userAgentsDir, "qa")), ["AGENT.md"]);
	assert.equal(r.paths.length, 1);
});

test("unclassifiable tool without restriction is allowed with a warning", async () => {
	const e = env();
	const r = await scaffoldAgent({ ...base, ...e, tools: ["read", "mystery_tool"] });
	assertOk(r);
	assert.equal(r.warnings.filter((w) => w.includes("mystery_tool")).length, 1);
	const ok = await scaffoldAgent({ ...base, ...e, name: "qb", tools: ["read", "mystery_tool"], extensions: ["x"], knownExtensionTools: { x: ["mystery_tool"] } });
	assertOk(ok);
	assert.deepEqual(ok.warnings, []);
});

test("unclassified tool classified via knownExtensionTools passes alongside restriction", async () => {
	const e = env();
	const r = await scaffoldAgent({
		...base,
		...e,
		tools: ["write", "mystery_tool"],
		extensions: ["x"],
		knownExtensionTools: { x: ["mystery_tool"] },
		templateConfigs: { write: { blockedPaths: ["a"] } },
	});
	assertOk(r, JSON.stringify(r));
});

test("template tool without config is the plain built-in and scaffolds fine", async () => {
	const e = env();
	const r = await scaffoldAgent({ ...base, ...e, tools: ["read", "write", "edit", "bash"] });
	assertOk(r, JSON.stringify(r));
	assert.deepEqual(fs.readdirSync(path.join(e.userAgentsDir, "qa")), ["AGENT.md"]);
});

type PatchableFs = Pick<typeof fsDefault, "renameSync" | "writeFileSync" | "mkdirSync">;

function patchFs<K extends keyof PatchableFs>(name: K, wrap: (orig: PatchableFs[K]) => PatchableFs[K]): () => void {
	const target: PatchableFs = fsDefault;
	const orig = target[name];
	target[name] = wrap(orig);
	syncBuiltinESMExports();
	return () => {
		target[name] = orig;
		syncBuiltinESMExports();
	};
}

async function seedOld(e: ScaffoldPaths): Promise<ScaffoldRequest> {
	const req: ScaffoldRequest = { ...base, ...e, tools: ["read"] };
	const seeded = await scaffoldAgent(req);
	assertOk(seeded);
	fs.writeFileSync(path.join(e.userAgentsDir, "qa", "keep.txt"), "old");
	return req;
}

test("force: rename failure after old moved aside restores old agent and returns the error", async () => {
	const e = env();
	const req = await seedOld(e);
	const before = snapshot(e.root);
	const restore = patchFs("renameSync", (orig) => (a, b) => {
		if (String(a).includes(".tmp-")) throw new Error("injected rename failure");
		return orig(a, b);
	});
	let r: ScaffoldResult;
	try {
		r = await scaffoldAgent({ ...req, force: true, tools: ["read", "grep"] });
	} finally {
		restore();
	}
	assertRefused(r);
	assert.match(r.errors[0], /injected rename failure/);
	assert.deepEqual(snapshot(e.root), before);
});

test("force: failed restore reports where the old agent is stranded", async () => {
	const e = env();
	const req = await seedOld(e);
	const restore = patchFs("renameSync", (orig) => (a, b) => {
		if (String(a).includes(".tmp-")) throw new Error("injected rename failure");
		if (String(a).includes(".old-")) throw new Error("injected restore failure");
		return orig(a, b);
	});
	let r: ScaffoldResult;
	try {
		r = await scaffoldAgent({ ...req, force: true });
	} finally {
		restore();
	}
	assertRefused(r);
	assert.match(r.errors[0], /injected rename failure/);
	assert.match(r.errors[0], /injected restore failure/);
	const stranded = fs.readdirSync(e.userAgentsDir).find((n) => n.includes(".old-"));
	assert.ok(stranded);
	assert.ok(r.errors[0].includes(path.join(e.userAgentsDir, stranded)));
	assert.equal(fs.readFileSync(path.join(e.userAgentsDir, stranded, "keep.txt"), "utf-8"), "old");
});

test("parent directory created by the routine is removed when a later step fails", async () => {
	const e = env();
	const restore = patchFs("writeFileSync", (orig) => (p, ...rest) => {
		if (String(p).endsWith("AGENT.md")) throw new Error("injected write failure");
		return orig(p, ...rest);
	});
	let r: ScaffoldResult;
	try {
		r = await scaffoldAgent({ ...base, ...e, tools: ["read"] });
	} finally {
		restore();
	}
	assertRefused(r);
	assert.match(r.errors[0], /injected write failure/);
	assert.equal(fs.existsSync(e.userAgentsDir), false);
	assert.equal(fs.existsSync(path.dirname(e.userAgentsDir)), false);
});

test("final placement fails if the target appeared after the exists check", async () => {
	const e = env();
	const finalDir = path.join(e.userAgentsDir, "qa");
	fs.mkdirSync(e.userAgentsDir, { recursive: true });
	const restore = patchFs("mkdirSync", (orig) => (...args: Parameters<PatchableFs["mkdirSync"]>) => {
		if (String(args[0]) === finalDir) orig(args[0]);
		return orig(...args);
	});
	let r: ScaffoldResult;
	try {
		r = await scaffoldAgent({ ...base, ...e, tools: ["read"] });
	} finally {
		restore();
	}
	assertRefused(r);
	assert.match(r.errors[0], /already exists.*force/s);
	assert.deepEqual(fs.readdirSync(finalDir), []);
	assert.deepEqual(fs.readdirSync(e.userAgentsDir), ["qa"]);
});

test("scaffold refuses template/extension clash and unlisted known extension, writing nothing", async () => {
	const e = env();
	const clash = await scaffoldAgent({
		...base, ...e, tools: ["write"], extensions: ["pi-x"], knownExtensionTools: { "pi-x": ["write"] },
		templateConfigs: { write: { blockedPaths: ["a"] } },
	});
	assertRefused(clash);
	assert.match(clash.errors.join("\n"), /"write" is template-backed/);
	const unlisted = await scaffoldAgent({ ...base, ...e, tools: ["read", "ck_semantic"], knownExtensionTools: { "ck-pi-extension": ["ck_semantic"] } });
	assertRefused(unlisted);
	assert.match(unlisted.errors.join("\n"), /"ck_semantic" is provided by extension "ck-pi-extension", which is not in this agent's extensions: list/);
	assert.equal(fs.existsSync(e.userAgentsDir), false);
});

test("typo'd template config key is refused with a did-you-mean suggestion, writing nothing", async () => {
	const e = env();
	const r = await scaffoldAgent({ ...base, ...e, tools: ["write"], templateConfigs: { write: { blockedPath: [] } } });
	assertRefused(r);
	assert.match(r.errors.join("\n"), /did you mean "blockedPaths"\?/);
	assert.equal(fs.existsSync(e.userAgentsDir), false);
});
