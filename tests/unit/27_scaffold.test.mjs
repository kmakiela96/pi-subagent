import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import fsDefault from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { REPO_ROOT } from "../support/helpers.mjs";
import { mkTmpDir } from "../support/unit-harness.mjs";
import { importSrc, SCAFFOLD, AGENTS, VALIDATION } from "../support/src.mjs";

const { scaffoldAgent: rawScaffold } = await importSrc(SCAFFOLD);
const { discoverAgents } = await importSrc(AGENTS);
const { validateAgentToolConfigs } = await importSrc(VALIDATION);
const { parseFrontmatter } = await import("@earendil-works/pi-coding-agent");

function env() {
	const root = mkTmpDir("scaf-");
	const userAgentsDir = path.join(root, "user", "agents");
	const projectAgentsDir = path.join(root, "proj", ".pi", "agents");
	return { root, userAgentsDir, projectAgentsDir };
}

function snapshot(dir) {
	const out = [];
	const walk = (d) => {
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

function scaffoldAgent(req) {
	const { userAgentsDir, projectAgentsDir, projectRoot, resolver, knownExtensionTools, root, ...rest } = req;
	const input = { tools: [], extensions: [], skills: [], templateConfigs: {}, ...rest };
	return rawScaffold(input, { userAgentsDir, projectAgentsDir, projectRoot, resolver, knownExtensionTools });
}

const base = { name: "qa", scope: "user", description: "Reviews things" };

test("refused requests leave filesystem unchanged", async () => {
	const e = env();
	fs.mkdirSync(e.userAgentsDir, { recursive: true });
	const before = snapshot(e.root);
	const w = { write: { blockedPaths: ["src/**"] } };
	const cases = [
		{ name: "../evil", tools: ["read"] },
		{ name: "Bad Name", tools: ["read"] },
		{ description: "  ", tools: ["read"] },
		{ tools: "read" },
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
		const r = await scaffoldAgent({ ...base, ...e, ...c });
		assert.equal(r.ok, false, JSON.stringify(c));
		assert.ok(r.errors.length > 0);
		assert.deepEqual(snapshot(e.root), before, JSON.stringify(c));
	}
	const conflict = await scaffoldAgent({ ...base, ...e, tools: ["write", "bash"], templateConfigs: w });
	assert.match(conflict.errors.join("\n"), /"bash".*"write"/s);
	assert.match(conflict.errors.join("\n"), /Ways forward/);
});

test("scaffold refuses ck_index with a restricted tool regardless of paths, allows it unrestricted", async () => {
	const e = env();
	for (const blockedPaths of [["src/**"], [".ck/**"], []]) {
		const r = await scaffoldAgent({ ...base, ...e, tools: ["write", "ck_index"], templateConfigs: { write: { blockedPaths } } });
		assert.equal(r.ok, false);
		assert.match(r.errors.join("\n"), /"ck_index"/);
		assert.equal(fs.existsSync(path.join(e.userAgentsDir, "qa")), false);
		assert.equal(fs.existsSync(path.join(e.userAgentsDir, "qa.md")), false);
		assert.equal(fs.existsSync(e.userAgentsDir), false);
	}
	const sem = await scaffoldAgent({ ...base, ...e, name: "sem", tools: ["write", "ck_semantic", "ck_hybrid"], extensions: ["ck-pi-extension"], knownExtensionTools: { "ck-pi-extension": ["ck_semantic", "ck_hybrid"] }, templateConfigs: { write: { blockedPaths: ["src/**"] } } });
	assert.equal(sem.ok, true, JSON.stringify(sem));
	const free = await scaffoldAgent({ ...base, ...e, name: "free", tools: ["read", "ck_index"] });
	assert.equal(free.ok, true, JSON.stringify(free));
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
	assert.equal(r.ok, true, JSON.stringify(r));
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
	assert.deepEqual(await validateAgentToolConfigs(agent), []);
});

test("project scope writes under the project agents dir", async () => {
	const e = env();
	const r = await scaffoldAgent({ ...base, ...e, scope: "project", tools: ["read"] });
	assert.equal(r.ok, true);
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
	assert.equal(r.ok, false);
	assert.match(r.errors[0], /already exists.*force/s);
	assert.deepEqual(snapshot(e.root), before);
	const f = await scaffoldAgent({ ...req, force: true, tools: ["read"], templateConfigs: {} });
	assert.equal(f.ok, true);
	assert.equal(fs.readFileSync(path.join(dir, "AGENT.md"), "utf-8").includes("HAND EDIT"), false);
	assert.equal(fs.existsSync(path.join(dir, "extra.txt")), false);
	assert.equal(fs.existsSync(path.join(dir, "tools")), false);
	assert.deepEqual(fs.readdirSync(e.userAgentsDir), ["qa"]);
});

test("system prompt body preserved verbatim", async () => {
	const e = env();
	const prompt = "You are QA.\n\n  - indented: yes\n---\nlast line\n";
	const r = await scaffoldAgent({ ...base, ...e, tools: ["read"], systemPrompt: prompt });
	assert.equal(r.ok, true);
	const content = fs.readFileSync(path.join(e.userAgentsDir, "qa", "AGENT.md"), "utf-8");
	assert.ok(content.endsWith(prompt));
	assert.equal(parseFrontmatter(content).body.trim(), prompt.trim());
});

test("read-only agent writes only AGENT.md", async () => {
	const e = env();
	const r = await scaffoldAgent({ ...base, ...e, tools: ["read", "grep"] });
	assert.equal(r.ok, true);
	assert.deepEqual(fs.readdirSync(path.join(e.userAgentsDir, "qa")), ["AGENT.md"]);
	assert.equal(r.paths.length, 1);
});

test("unclassifiable tool without restriction is allowed with a warning", async () => {
	const e = env();
	const r = await scaffoldAgent({ ...base, ...e, tools: ["read", "mystery_tool"] });
	assert.equal(r.ok, true);
	assert.equal(r.warnings.filter((w) => w.includes("mystery_tool")).length, 1);
	const ok = await scaffoldAgent({ ...base, ...e, name: "qb", tools: ["read", "mystery_tool"], extensions: ["x"], knownExtensionTools: { x: ["mystery_tool"] } });
	assert.equal(ok.ok, true);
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
	assert.equal(r.ok, true, JSON.stringify(r));
});

test("template tool without config is the plain built-in and scaffolds fine", async () => {
	const e = env();
	const r = await scaffoldAgent({ ...base, ...e, tools: ["read", "write", "edit", "bash"] });
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.deepEqual(fs.readdirSync(path.join(e.userAgentsDir, "qa")), ["AGENT.md"]);
});

function patchFs(name, wrap) {
	const orig = fsDefault[name];
	fsDefault[name] = wrap(orig);
	syncBuiltinESMExports();
	return () => {
		fsDefault[name] = orig;
		syncBuiltinESMExports();
	};
}

async function seedOld(e) {
	const req = { ...base, ...e, tools: ["read"] };
	assert.equal((await scaffoldAgent(req)).ok, true);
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
	let r;
	try {
		r = await scaffoldAgent({ ...req, force: true, tools: ["read", "grep"] });
	} finally {
		restore();
	}
	assert.equal(r.ok, false);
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
	let r;
	try {
		r = await scaffoldAgent({ ...req, force: true });
	} finally {
		restore();
	}
	assert.equal(r.ok, false);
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
	let r;
	try {
		r = await scaffoldAgent({ ...base, ...e, tools: ["read"] });
	} finally {
		restore();
	}
	assert.equal(r.ok, false);
	assert.match(r.errors[0], /injected write failure/);
	assert.equal(fs.existsSync(e.userAgentsDir), false);
	assert.equal(fs.existsSync(path.dirname(e.userAgentsDir)), false);
});

test("final placement fails if the target appeared after the exists check", async () => {
	const e = env();
	const finalDir = path.join(e.userAgentsDir, "qa");
	fs.mkdirSync(e.userAgentsDir, { recursive: true });
	const restore = patchFs("mkdirSync", (orig) => (p, ...rest) => {
		if (String(p) === finalDir) orig(p);
		return orig(p, ...rest);
	});
	let r;
	try {
		r = await scaffoldAgent({ ...base, ...e, tools: ["read"] });
	} finally {
		restore();
	}
	assert.equal(r.ok, false);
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
	assert.equal(clash.ok, false);
	assert.match(clash.errors.join("\n"), /"write" is template-backed/);
	const unlisted = await scaffoldAgent({ ...base, ...e, tools: ["read", "ck_semantic"], knownExtensionTools: { "ck-pi-extension": ["ck_semantic"] } });
	assert.equal(unlisted.ok, false);
	assert.match(unlisted.errors.join("\n"), /"ck_semantic" is provided by extension "ck-pi-extension", which is not in this agent's extensions: list/);
	assert.equal(fs.existsSync(e.userAgentsDir), false);
});

test("typo'd template config key is refused with a did-you-mean suggestion, writing nothing", async () => {
	const e = env();
	const r = await scaffoldAgent({ ...base, ...e, tools: ["write"], templateConfigs: { write: { blockedPath: [] } } });
	assert.equal(r.ok, false);
	assert.match(r.errors.join("\n"), /did you mean "blockedPaths"\?/);
	assert.equal(fs.existsSync(e.userAgentsDir), false);
});
