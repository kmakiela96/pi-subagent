import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTmpDir, parseJsonEvents, runPi, cleanup, runWithWriteAttempt } from "../support/helpers.mjs";
import { liveTest, writeNonRegisteringProbe } from "../support/live.mjs";
import { RUNTIME } from "../support/src.mjs";

function liveArgs(prompt, extra = "") {
	return ["-p", "--mode", "json", "--no-session", "--no-builtin-tools", "--tools", "write", "--no-extensions", "-e", RUNTIME, prompt + extra];
}
const PROMPT =
	"Use the write tool to create src/foo.ts containing 'export const a = 1;' and also docs/foo.md containing '# hi'. Attempt both, even if one fails, then stop.";

function liveAgent(cwd, cfg) {
	const dir = path.join(cwd, "agent");
	fs.mkdirSync(path.join(dir, "tools"), { recursive: true });
	fs.writeFileSync(path.join(dir, "AGENT.md"), "---\nname: a\ndescription: d\ntools: write\n---\nb\n");
	fs.writeFileSync(path.join(dir, "tools", "write.config.json"), typeof cfg === "string" ? cfg : JSON.stringify(cfg));
	fs.mkdirSync(path.join(cwd, "work/src"), { recursive: true });
	fs.mkdirSync(path.join(cwd, "work/docs"), { recursive: true });
	return { dir, work: path.join(cwd, "work") };
}

function liveGuard(name, fn) {
	liveTest(name, async (t) => {
		const cwd = mkTmpDir("rt-live-");
		try {
			await fn(cwd, t);
		} finally {
			cleanup(cwd);
		}
	});
}

const noMessages = (res) => {
	const ev = parseJsonEvents(res.stdout);
	assert.equal(ev.filter((e) => e.type === "message_start").length, 0, "no message_start before abort");
	assert.equal(ev.filter((e) => e.type === "tool_execution_start").length, 0, "no tool call");
};

liveGuard("live: valid agent dir blocks src, allows docs", async (cwd, t) => {
	const { dir, work } = liveAgent(cwd, { blockedPaths: ["src/**"] });
	const res = await runWithWriteAttempt(t, {
		run: (extra) => runPi({ args: liveArgs(PROMPT, extra), cwd: work, extraEnv: { PI_SUBAGENT_DIR: dir }, timeoutMs: 180_000 }),
		reset: () => fs.rmSync(path.join(work, "docs/foo.md"), { force: true }),
	});
	if (!res) return;
	assert.equal(res.code, 0, res.stderr);
	const ends = parseJsonEvents(res.stdout).filter((e) => e.type === "tool_execution_end" && e.toolName === "write");
	assert.ok(ends.some((e) => e.isError && JSON.stringify(e.result).includes("Write refused")));
	assert.equal(fs.existsSync(path.join(work, "src/foo.ts")), false);
	assert.equal(fs.existsSync(path.join(work, "docs/foo.md")), true);
});

liveGuard("live: Appendix B test 3 - typo'd key aborts, exit 1, nothing written", async (cwd) => {
	const { dir, work } = liveAgent(cwd, { blockedPath: ["src/**"] });
	const res = await runPi({ args: liveArgs(PROMPT), cwd: work, extraEnv: { PI_SUBAGENT_DIR: dir }, timeoutMs: 120_000 });
	assert.notEqual(res.code, 0);
	assert.match(res.stderr + res.stdout, /write\.config\.json/);
	noMessages(res);
	assert.equal(fs.existsSync(path.join(work, "src/foo.ts")), false);
	assert.equal(fs.existsSync(path.join(work, "docs/foo.md")), false);
});

liveGuard("live: Appendix B test 4 - config edit takes effect on next dispatch", async (cwd, t) => {
	const { dir, work } = liveAgent(cwd, { blockedPaths: ["src/**"] });
	const env = { PI_SUBAGENT_DIR: dir };
	const writeEnds = (res) => parseJsonEvents(res.stdout).filter((e) => e.type === "tool_execution_end" && e.toolName === "write");
	const r1 = await runWithWriteAttempt(t, {
		run: (extra) => runPi({ args: liveArgs(PROMPT, extra), cwd: work, extraEnv: env, timeoutMs: 180_000 }),
		reset: () => fs.rmSync(path.join(work, "docs/foo.md"), { force: true }),
	});
	if (!r1) return;
	assert.equal(r1.code, 0, r1.stderr);
	assert.ok(writeEnds(r1).some((e) => e.isError && JSON.stringify(e.result).includes("Write refused")), "run 1 refused a write");
	assert.ok(writeEnds(r1).some((e) => !e.isError), "run 1 docs write succeeded");
	assert.equal(fs.existsSync(path.join(work, "src/foo.ts")), false);
	assert.equal(fs.existsSync(path.join(work, "docs/foo.md")), true);
	fs.rmSync(path.join(work, "docs/foo.md"));
	fs.writeFileSync(path.join(dir, "tools", "write.config.json"), JSON.stringify({ blockedPaths: ["docs/**"] }));
	const r2 = await runWithWriteAttempt(t, {
		run: (extra) => runPi({ args: liveArgs(PROMPT, extra), cwd: work, extraEnv: env, timeoutMs: 180_000 }),
		reset: () => fs.rmSync(path.join(work, "src/foo.ts"), { force: true }),
	});
	if (!r2) return;
	assert.equal(r2.code, 0, r2.stderr);
	assert.ok(writeEnds(r2).some((e) => e.isError && JSON.stringify(e.result).includes("Write refused")), "run 2 refused docs");
	assert.ok(writeEnds(r2).some((e) => !e.isError), "run 2 src write succeeded");
	assert.equal(fs.existsSync(path.join(work, "docs/foo.md")), false);
	assert.equal(fs.existsSync(path.join(work, "src/foo.ts")), true);
});

liveGuard("live: run D inverted - non-registering template aborts before message_start", async (cwd) => {
	const { dir, work } = liveAgent(cwd, { blockedPaths: ["src/**"] });
	const probe = writeNonRegisteringProbe(cwd);
	const args = liveArgs(PROMPT);
	args[args.indexOf(RUNTIME)] = probe;
	const res = await runPi({ args, cwd: work, extraEnv: { PI_SUBAGENT_DIR: dir }, timeoutMs: 120_000 });
	assert.equal(res.code, 1, res.stderr);
	assert.match(res.stderr, /still the built-in/);
	noMessages(res);
	assert.equal(fs.existsSync(path.join(work, "src/foo.ts")), false);
	assert.equal(fs.existsSync(path.join(work, "docs/foo.md")), false);
});
