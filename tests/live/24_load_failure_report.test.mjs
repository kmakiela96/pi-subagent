import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTmpDir, parseJsonEvents, runPi, cleanup } from "../support/helpers.mjs";
import { liveTest, writeNonRegisteringProbe } from "../support/live.mjs";

const PROMPT = "Use the write tool to create src/foo.ts containing 'x' and docs/foo.md containing 'y'. Attempt both, then stop.";

liveTest("(e) unconfirmable restriction (non-registering template) aborts before any message_start or tool call", async () => {
	const cwd = mkTmpDir("lf-live-");
	try {
		const work = path.join(cwd, "work");
		fs.mkdirSync(path.join(work, "src"), { recursive: true });
		fs.mkdirSync(path.join(work, "docs"), { recursive: true });
		const dir = path.join(cwd, "agent");
		fs.mkdirSync(path.join(dir, "tools"), { recursive: true });
		fs.writeFileSync(path.join(dir, "AGENT.md"), "---\nname: a\ndescription: d\ntools: write\n---\nb\n");
		fs.writeFileSync(path.join(dir, "tools", "write.config.json"), JSON.stringify({ blockedPaths: ["src/**"] }));
		const probe = writeNonRegisteringProbe(cwd);
		const args = ["-p", "--mode", "json", "--no-session", "--no-builtin-tools", "--tools", "write", "--no-extensions", "-e", probe, PROMPT];
		const res = await runPi({ args, cwd: work, extraEnv: { PI_SUBAGENT_DIR: dir }, timeoutMs: 120_000 });
		assert.notEqual(res.code, 0, res.stderr);
		const ev = parseJsonEvents(res.stdout);
		assert.equal(ev.filter((e) => e.type === "message_start").length, 0);
		assert.equal(ev.filter((e) => e.type === "tool_execution_start").length, 0);
		assert.equal(fs.existsSync(path.join(work, "src/foo.ts")), false);
		assert.equal(fs.existsSync(path.join(work, "docs/foo.md")), false);
	} finally {
		cleanup(cwd);
	}
});
