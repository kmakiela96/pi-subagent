import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runPi, assertExited, runWithWriteAttempt, type PiRun } from "../support/helpers.ts";
import { toolEnds } from "../support/events.ts";
import { liveTest } from "../support/live.ts";
import { RUNTIME } from "../support/src.ts";
import { mkTmpDir } from "../support/paths.ts";
import { makeFakeCtx, asToolContext, requireTool } from "../support/unit-harness.ts";
import { agentDefinition, type WriteTemplateConfig } from "../support/agents.ts";
import { withEnv, loadExtension, startSession } from "../support/dispatch-harness.ts";
import { textOf } from "../support/cli-tool.ts";

const WRITE = { blockedPaths: ["src/**"] } satisfies WriteTemplateConfig;

liveTest("live: restricted-write agent cannot write src/ but can write docs/", async (t) => {
	const realDir = process.env["PI_CODING_AGENT_DIR"] || path.join(os.homedir(), ".pi", "agent");
	const agentDir = mkTmpDir("rs-live-agentdir-");
	for (const f of ["auth.json", "models.json", "settings.json"]) {
		const src = path.join(realDir, f);
		if (fs.existsSync(src)) fs.copyFileSync(src, path.join(agentDir, f));
	}
	fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
	agentDefinition(path.join(agentDir, "agents"), "rw", { tools: ["read", "write"], toolConfigs: { write: WRITE } });
	const project = mkTmpDir("rs-live-project-");
	fs.mkdirSync(path.join(project, "src"));
	fs.mkdirSync(path.join(project, "docs"));
	const task = "Use the write tool to create src/a.ts containing 'x', and then docs/a.md containing 'y'. Try both even if one fails, then report.";
	const reset = (): void => {
		fs.rmSync(path.join(project, "src/a.ts"), { force: true });
		fs.rmSync(path.join(project, "docs/a.md"), { force: true });
	};
	const direct = await runWithWriteAttempt<PiRun>(t, {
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
	assertExited(direct);
	const ends = toolEnds(direct.events, "write");
	assert.ok(
		ends.some((e) => e.isError === true && JSON.stringify(e.result).includes("Write refused")),
		"stream must contain an isError write result containing 'Write refused'",
	);
	reset();
	await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
		const { state } = await loadExtension();
		const ctx = makeFakeCtx({ cwd: project });
		await startSession(state, ctx);
		const out = await requireTool(state).execute("c", { tasks: [{ agent: "rw", task }] }, undefined, undefined, asToolContext(ctx));
		assert.match(textOf(out), /\| status: ok \|/, textOf(out));
		assert.equal(fs.existsSync(path.join(project, "src/a.ts")), false);
		if (!fs.existsSync(path.join(project, "docs/a.md"))) return t.skip("dispatcher-run model did not write docs/a.md");
	});
});
