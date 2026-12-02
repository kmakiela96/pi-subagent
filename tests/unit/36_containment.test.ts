import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadConfig } from "../../extensions/subagent/shared/config.ts";
import { resolveCwd } from "../../extensions/subagent/run/resources.ts";
import { scaffoldAgent } from "../../extensions/subagent/scaffold/scaffold.ts";
import { findBlockingPattern } from "../../extensions/subagent/tool-templates/templates/write.ts";
import { mkTmpDir } from "../support/paths.ts";
import { cleanup } from "../support/helpers.ts";
import { makeResolvedConfig, writeGlobalConfig } from "../support/config.ts";
import type { ScaffoldInput } from "../support/types.ts";

function caseInsensitive(dir: string): boolean {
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
		writeGlobalConfig(agentDir, { cwdAllowlist: [path.join(root, "alloweddir")] });
		const cfg = loadConfig(agentDir);
		assert.deepEqual(cfg.base.cwdAllowlist, [real]);
		const parent = path.join(root, "parent");
		fs.mkdirSync(parent);
		const r = resolveCwd(real, parent, cfg.base, { kind: "top-level" });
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
		const cfg = makeResolvedConfig({ cwdAllowlist: [] });
		const up = resolveCwd("../outside", proj, cfg, { kind: "top-level" });
		assert.ok(!up.ok, "expected refusal");
		assert.match(up.error, /outside the containment root/);
		const link = resolveCwd("link", proj, cfg, { kind: "top-level" });
		assert.ok(!link.ok, "expected refusal");
		assert.match(link.error, /outside the containment root/);
		fs.mkdirSync(path.join(proj, "in"));
		assert.equal(resolveCwd("in", proj, cfg, { kind: "top-level" }).ok, true);
	} finally {
		cleanup(root);
	}
});

test("resolveCwd with an inherited root: an omitted cwd and a symlink are judged against that root, and no allowlist widens it", () => {
	const root = fs.realpathSync.native(mkTmpDir("rcwd-inh-"));
	try {
		const inherited = path.join(root, "inherited");
		const inside = path.join(inherited, "inside");
		const elsewhere = path.join(root, "elsewhere");
		fs.mkdirSync(inside, { recursive: true });
		fs.mkdirSync(elsewhere);
		fs.symlinkSync(elsewhere, path.join(inherited, "link"));
		const cfg = makeResolvedConfig({ cwdAllowlist: [elsewhere] });
		const containment = { kind: "inherited", root: inherited } as const;

		assert.deepEqual(resolveCwd(undefined, inside, cfg, containment), { ok: true, cwd: inside, viaAllowlist: false });
		const omitted = resolveCwd(undefined, elsewhere, cfg, containment);
		assert.ok(!omitted.ok);
		assert.deepEqual(omitted.failure, { kind: "outside-root", scope: "inherited", cwd: elsewhere, root: inherited });
		assert.match(omitted.error, /inherited from the top-level session/);

		const link = resolveCwd("link", inherited, cfg, containment);
		assert.ok(!link.ok);
		assert.deepEqual(link.failure, { kind: "outside-root", scope: "inherited", cwd: elsewhere, root: inherited });
		const listed = resolveCwd(elsewhere, inherited, cfg, containment);
		assert.ok(!listed.ok, "an allowlist entry never widens an inherited root");
		assert.equal(resolveCwd("inside", inherited, cfg, containment).ok, true);
		assert.equal(resolveCwd("nope", inherited, cfg, containment).ok, false);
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

const base: ScaffoldInput = { name: "qa", scope: "project", description: "Reviews things", tools: ["read"], extensions: [], skills: [], templateConfigs: {} };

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
		assert.ok(!r.ok, "expected refusal");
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
