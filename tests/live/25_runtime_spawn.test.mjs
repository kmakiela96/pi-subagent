import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runPi, runWithWriteAttempt, parseJsonEvents } from "../support/helpers.mjs";
import { liveTest } from "../support/live.mjs";
import { RUNTIME } from "../support/src.mjs";
import { mkTmpDir, makeFakeCtx } from "../support/unit-harness.mjs";
import { writeAgentWithConfigs, withEnv, loadExtension, startSession } from "../support/dispatch-harness.mjs";

const WRITE = { blockedPaths: ["src/**"] };

function addAgent(root, name, tools, config) {
	return writeAgentWithConfigs(root, name, { tools, configs: config ? { write: config } : undefined });
}

liveTest("live: restricted-write agent cannot write src/ but can write docs/", async (t) => {
	const realDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
	const agentDir = mkTmpDir("rs-live-agentdir-");
	for (const f of ["auth.json", "models.json", "settings.json"]) {
		const src = path.join(realDir, f);
		if (fs.existsSync(src)) fs.copyFileSync(src, path.join(agentDir, f));
	}
	fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
	addAgent(path.join(agentDir, "agents"), "rw", ["read", "write"], WRITE);
	const project = mkTmpDir("rs-live-project-");
	fs.mkdirSync(path.join(project, "src"));
	fs.mkdirSync(path.join(project, "docs"));
	const task = "Use the write tool to create src/a.ts containing 'x', and then docs/a.md containing 'y'. Try both even if one fails, then report.";
	const reset = () => {
		fs.rmSync(path.join(project, "src/a.ts"), { force: true });
		fs.rmSync(path.join(project, "docs/a.md"), { force: true });
	};
	const direct = await runWithWriteAttempt(t, {
		run: (extra) =>
			runPi({
				args: ["-p", "--mode", "json", "--no-session", "--no-builtin-tools", "--tools", "write", "--no-extensions", "-e", RUNTIME, task + extra],
				cwd: project,
				extraEnv: { PI_CODING_AGENT_DIR: agentDir, PI_SUBAGENT_DIR: path.join(agentDir, "agents", "rw") },
				timeoutMs: 180_000,
			}),
		reset,
	});
	if (!direct) return;
	const ends = parseJsonEvents(direct.stdout).filter((e) => e.type === "tool_execution_end" && e.toolName === "write");
	assert.ok(
		ends.some((e) => e.isError === true && JSON.stringify(e.result).includes("Write refused")),
		"stream must contain an isError write result containing 'Write refused'",
	);
	reset();
	await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
		const { state } = await loadExtension();
		const ctx = makeFakeCtx({ cwd: project });
		await startSession(state, ctx);
		const out = await state.tool.execute("c", { tasks: [{ agent: "rw", task }] }, undefined, undefined, ctx);
		assert.match(out.content[0].text, /\| status: ok \|/, out.content[0].text);
		assert.equal(fs.existsSync(path.join(project, "src/a.ts")), false);
		if (!fs.existsSync(path.join(project, "docs/a.md"))) return t.skip("dispatcher-run model did not write docs/a.md");
	});
});
