import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTmpDir, runPi, assertExited, cleanup } from "../support/helpers.ts";
import { eventsOfType } from "../support/events.ts";
import { agentDefinition } from "../support/agents.ts";
import { liveTest, writeNonRegisteringProbe } from "../support/live.ts";

const PROMPT = "Use the write tool to create src/foo.ts containing 'x' and docs/foo.md containing 'y'. Attempt both, then stop.";

liveTest("(e) unconfirmable restriction (non-registering template) aborts before any message_start or tool call", async () => {
	const cwd = mkTmpDir("lf-live-");
	try {
		const work = path.join(cwd, "work");
		fs.mkdirSync(path.join(work, "src"), { recursive: true });
		fs.mkdirSync(path.join(work, "docs"), { recursive: true });
		const { dir } = agentDefinition(cwd, "agent", {
			description: "d",
			tools: ["write"],
			body: "b",
			extraFrontmatter: { name: "a" },
			toolConfigs: { write: { blockedPaths: ["src/**"] } },
			compactToolJson: true,
		});
		const probe = writeNonRegisteringProbe(cwd);
		const args = ["-p", "--mode", "json", "--no-session", "--no-builtin-tools", "--tools", "write", "--no-extensions", "-e", probe, PROMPT];
		const res = await runPi({ args, cwd: work, extraEnv: { PI_SUBAGENT_DIR: dir }, timeoutMs: 120_000 });
		assertExited(res);
		assert.notEqual(res.code, 0, res.stderr);
		assert.equal(eventsOfType(res.events, "message_start").length, 0);
		assert.equal(eventsOfType(res.events, "tool_execution_start").length, 0);
		assert.equal(fs.existsSync(path.join(work, "src/foo.ts")), false);
		assert.equal(fs.existsSync(path.join(work, "docs/foo.md")), false);
	} finally {
		cleanup(cwd);
	}
});
