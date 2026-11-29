import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { buildScaffoldContext, runScaffoldTool, type HostScaffoldEnv } from "../../extensions/subagent/scaffold/entry.ts";
import { mkTmpDir } from "../support/paths.ts";
import type { ScaffoldInput } from "../support/types.ts";

function repo(top: string): void {
	fs.mkdirSync(top, { recursive: true });
	execFileSync("git", ["init", "-q"], { cwd: top, stdio: "ignore" });
}

function hostEnv(cwd: string): HostScaffoldEnv {
	return { cwd, hasUI: true, isProjectTrusted: () => true, ui: { confirm: async () => true } };
}

const params: Partial<ScaffoldInput> = { name: "qa", scope: "project", description: "d", tools: ["read"] };

test("target falls back to <containmentRoot>/.pi/agents when no project agents dir exists", () => {
	const base = mkTmpDir("tgt-");
	const top = path.join(base, "repo");
	repo(top);
	fs.mkdirSync(path.join(top, "sub"));
	const ctx = buildScaffoldContext(hostEnv(path.join(top, "sub")), path.join(base, "agent"));
	assert.equal(ctx.projectAgentsDir, path.join(top, ".pi", "agents"));
	assert.equal(ctx.projectRoot, top);
});

test("target is the nearest existing .pi/agents, not the git root one", () => {
	const base = mkTmpDir("tgt-");
	const top = path.join(base, "repo");
	repo(top);
	fs.mkdirSync(path.join(top, ".pi", "agents"), { recursive: true });
	fs.mkdirSync(path.join(top, "pkg", ".pi", "agents"), { recursive: true });
	fs.mkdirSync(path.join(top, "pkg", "sub"), { recursive: true });
	const ctx = buildScaffoldContext(hostEnv(path.join(top, "pkg", "sub")), path.join(base, "agent"));
	assert.equal(ctx.projectAgentsDir, path.join(top, "pkg", ".pi", "agents"));
});

test("narrow case: an ancestor below the git root holding .pi/agents is the target and is writable", async () => {
	const base = mkTmpDir("tgt-");
	const top = path.join(base, "repo");
	repo(top);
	const mid = path.join(top, "packages", "app");
	fs.mkdirSync(path.join(mid, ".pi", "agents"), { recursive: true });
	fs.mkdirSync(path.join(mid, "src", "deep"), { recursive: true });
	const cwd = path.join(mid, "src", "deep");
	const r = await runScaffoldTool(params, hostEnv(cwd));
	assert.equal(r.isError, false, r.text);
	assert.ok(fs.existsSync(path.join(mid, ".pi", "agents", "qa", "AGENT.md")));
	assert.equal(fs.existsSync(path.join(top, ".pi")), false);
});

test("nearest .pi/agents above the git root is refused as an escape and nothing is written", async () => {
	const base = mkTmpDir("tgt-");
	const top = path.join(base, "outer", "repo");
	repo(top);
	const outerAgents = path.join(base, "outer", ".pi", "agents");
	fs.mkdirSync(outerAgents, { recursive: true });
	fs.mkdirSync(path.join(top, "sub"), { recursive: true });
	const ctx = buildScaffoldContext(hostEnv(path.join(top, "sub")), path.join(base, "agent"));
	assert.equal(ctx.projectAgentsDir, outerAgents);
	const r = await runScaffoldTool(params, hostEnv(path.join(top, "sub")));
	assert.equal(r.isError, true);
	assert.match(r.text, /outside/);
	assert.deepEqual(fs.readdirSync(outerAgents), []);
});
