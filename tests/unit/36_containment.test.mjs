import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTmpDir, cleanup } from "../support/helpers.mjs";
import { importSrc, WRITE_TEMPLATE, CONFIG, SCAFFOLD } from "../support/src.mjs";

const { loadConfig, DEFAULT_CONFIG } = await importSrc(CONFIG);
const { resolveCwd } = await importSrc("run/resources.ts");
const { scaffoldAgent } = await importSrc(SCAFFOLD);
const { findBlockingPattern } = await import(WRITE_TEMPLATE);

function caseInsensitive(dir) {
	const probe = path.join(dir, "CaseProbe");
	fs.mkdirSync(probe);
	const result = fs.existsSync(path.join(dir, "caseprobe"));
	fs.rmSync(probe, { recursive: true });
	return result;
}

test("config: wrong-case cwdAllowlist entry canonicalizes to the real directory and admits it", (t) => {
	const root = fs.realpathSync.native(mkTmpDir("cfgcase-"));
	try {
		if (!caseInsensitive(root)) {
			t.skip("temp filesystem is case-sensitive");
			return;
		}
		const real = path.join(root, "AllowedDir");
		fs.mkdirSync(real);
		const agentDir = path.join(root, "agent");
		fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
		fs.writeFileSync(path.join(agentDir, "extensions", "subagent.json"), JSON.stringify({ cwdAllowlist: [path.join(root, "alloweddir")] }));
		const cfg = loadConfig(agentDir);
		assert.deepEqual(cfg.base.cwdAllowlist, [real]);
		const parent = path.join(root, "parent");
		fs.mkdirSync(parent);
		const r = resolveCwd(real, parent, cfg.base);
		assert.deepEqual(r, { ok: true, cwd: real, viaAllowlist: true });
	} finally {
		cleanup(root);
	}
});

test("resolveCwd refuses ../outside and a symlink inside the root pointing outside", () => {
	const root = fs.realpathSync.native(mkTmpDir("rcwd-"));
	try {
		const proj = path.join(root, "proj");
		const outside = path.join(root, "outside");
		fs.mkdirSync(proj);
		fs.mkdirSync(outside);
		fs.symlinkSync(outside, path.join(proj, "link"));
		const cfg = { ...DEFAULT_CONFIG, cwdAllowlist: [] };
		const up = resolveCwd("../outside", proj, cfg);
		assert.equal(up.ok, false);
		assert.match(up.error, /outside the containment root/);
		const link = resolveCwd("link", proj, cfg);
		assert.equal(link.ok, false);
		assert.match(link.error, /outside the containment root/);
		fs.mkdirSync(path.join(proj, "in"));
		assert.equal(resolveCwd("in", proj, cfg).ok, true);
	} finally {
		cleanup(root);
	}
});

test("findBlockingPattern blocks .. traversal and a symlinked dir pointing at a blocked path", () => {
	const cwd = fs.realpathSync.native(mkTmpDir("fbp-"));
	try {
		fs.mkdirSync(path.join(cwd, "sub"));
		fs.mkdirSync(path.join(cwd, "secrets"));
		fs.symlinkSync(path.join(cwd, "secrets"), path.join(cwd, "innocent"));
		assert.equal(findBlockingPattern(cwd, "sub/../.env", [".env"]), ".env");
		assert.equal(findBlockingPattern(cwd, "sub/../../x/../" + path.basename(cwd) + "/.env", [".env"]), ".env");
		assert.equal(findBlockingPattern(cwd, "innocent/key.pem", ["secrets/**"]), "secrets/**");
		assert.equal(findBlockingPattern(cwd, "sub/ok.txt", [".env", "secrets/**"]), undefined);
	} finally {
		cleanup(cwd);
	}
});

const base = { name: "qa", scope: "project", description: "Reviews things", tools: ["read"], extensions: [], skills: [], templateConfigs: {} };

test("scaffold refuses when the project agents dir itself is a symlink outside the project", async () => {
	const root = fs.realpathSync.native(mkTmpDir("scafsym-"));
	try {
		const project = path.join(root, "proj");
		const outside = path.join(root, "outside");
		fs.mkdirSync(path.join(project, ".pi"), { recursive: true });
		fs.mkdirSync(outside);
		const projectAgentsDir = path.join(project, ".pi", "agents");
		fs.symlinkSync(outside, projectAgentsDir);
		const r = await scaffoldAgent(base, { userAgentsDir: path.join(root, "user", "agents"), projectAgentsDir, projectRoot: project });
		assert.equal(r.ok, false);
		assert.match(r.errors.join("\n"), /symlink escape/);
		assert.deepEqual(fs.readdirSync(outside), []);
	} finally {
		cleanup(root);
	}
});

test("scaffold accepts a project agents dir under a child named like '..foo'", async () => {
	const root = fs.realpathSync.native(mkTmpDir("scafdot-"));
	try {
		const project = path.join(root, "proj");
		fs.mkdirSync(project);
		const projectAgentsDir = path.join(project, "..foo", "agents");
		const r = await scaffoldAgent(base, { userAgentsDir: path.join(root, "user", "agents"), projectAgentsDir, projectRoot: project });
		assert.equal(r.ok, true, JSON.stringify(r));
		assert.ok(fs.existsSync(path.join(projectAgentsDir, "qa")) || fs.existsSync(path.join(projectAgentsDir, "qa.md")));
	} finally {
		cleanup(root);
	}
});
