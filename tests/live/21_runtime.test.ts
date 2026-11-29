import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTmpDir, runPi, assertExited, cleanup, runWithWriteAttempt, type ExitedRun, type PiRun } from "../support/helpers.ts";
import { eventsOfType, toolEnds } from "../support/events.ts";
import { agentDefinition, type WriteTemplateConfig } from "../support/agents.ts";
import { liveTest, writeNonRegisteringProbe } from "../support/live.ts";
import { RUNTIME } from "../support/src.ts";

function liveArgs(prompt: string, extra = "", ext: string = RUNTIME): string[] {
	return ["-p", "--mode", "json", "--no-session", "--no-builtin-tools", "--tools", "write", "--no-extensions", "-e", ext, prompt + extra];
}
const PROMPT =
	"Use the write tool to create src/foo.ts containing 'export const a = 1;' and also docs/foo.md containing '# hi'. Attempt both, even if one fails, then stop.";

interface LiveAgent {
	readonly dir: string;
	readonly work: string;
}

function liveAgent(cwd: string, cfg: WriteTemplateConfig | { readonly rawWriteConfig: string }): LiveAgent {
	const spec = "rawWriteConfig" in cfg
		? { rawToolFiles: { "write.config.json": cfg.rawWriteConfig } }
		: { toolConfigs: { write: cfg }, compactToolJson: true };
	const { dir } = agentDefinition(cwd, "agent", {
		description: "d",
		tools: ["write"],
		body: "b",
		extraFrontmatter: { name: "a" },
		...spec,
	});
	fs.mkdirSync(path.join(cwd, "work/src"), { recursive: true });
	fs.mkdirSync(path.join(cwd, "work/docs"), { recursive: true });
	return { dir, work: path.join(cwd, "work") };
}

function liveGuard(name: string, fn: (cwd: string, t: TestContext) => Promise<void>): void {
	liveTest(name, async (t) => {
		const cwd = mkTmpDir("rt-live-");
		try {
			await fn(cwd, t);
		} finally {
			cleanup(cwd);
		}
	});
}

const noMessages = (res: ExitedRun): void => {
	assert.equal(eventsOfType(res.events, "message_start").length, 0, "no message_start before abort");
	assert.equal(eventsOfType(res.events, "tool_execution_start").length, 0, "no tool call");
};

const refusedWrite = (res: ExitedRun): boolean => toolEnds(res.events, "write").some((e) => e.isError && JSON.stringify(e.result).includes("Write refused"));
const succeededWrite = (res: ExitedRun): boolean => toolEnds(res.events, "write").some((e) => !e.isError);

liveGuard("live: valid agent dir blocks src, allows docs", async (cwd, t) => {
	const { dir, work } = liveAgent(cwd, { blockedPaths: ["src/**"] });
	const res = await runWithWriteAttempt<PiRun>(t, {
		run: (extra) => runPi({ args: liveArgs(PROMPT, extra), cwd: work, extraEnv: { PI_SUBAGENT_DIR: dir }, timeoutMs: 180_000 }),
		reset: () => fs.rmSync(path.join(work, "docs/foo.md"), { force: true }),
	});
	if (!res) return;
	assertExited(res);
	assert.equal(res.code, 0, res.stderr);
	assert.ok(refusedWrite(res));
	assert.equal(fs.existsSync(path.join(work, "src/foo.ts")), false);
	assert.equal(fs.existsSync(path.join(work, "docs/foo.md")), true);
});

liveGuard("live: Appendix B test 3 - typo'd key aborts, exit 1, nothing written", async (cwd) => {
	const { dir, work } = liveAgent(cwd, { rawWriteConfig: JSON.stringify({ blockedPath: ["src/**"] }) });
	const res = await runPi({ args: liveArgs(PROMPT), cwd: work, extraEnv: { PI_SUBAGENT_DIR: dir }, timeoutMs: 120_000 });
	assertExited(res);
	assert.notEqual(res.code, 0);
	assert.match(res.stderr + res.stdout, /write\.config\.json/);
	noMessages(res);
	assert.equal(fs.existsSync(path.join(work, "src/foo.ts")), false);
	assert.equal(fs.existsSync(path.join(work, "docs/foo.md")), false);
});

liveGuard("live: Appendix B test 4 - config edit takes effect on next dispatch", async (cwd, t) => {
	const { dir, work } = liveAgent(cwd, { blockedPaths: ["src/**"] });
	const env = { PI_SUBAGENT_DIR: dir };
	const r1 = await runWithWriteAttempt<PiRun>(t, {
		run: (extra) => runPi({ args: liveArgs(PROMPT, extra), cwd: work, extraEnv: env, timeoutMs: 180_000 }),
		reset: () => fs.rmSync(path.join(work, "docs/foo.md"), { force: true }),
	});
	if (!r1) return;
	assertExited(r1);
	assert.equal(r1.code, 0, r1.stderr);
	assert.ok(refusedWrite(r1), "run 1 refused a write");
	assert.ok(succeededWrite(r1), "run 1 docs write succeeded");
	assert.equal(fs.existsSync(path.join(work, "src/foo.ts")), false);
	assert.equal(fs.existsSync(path.join(work, "docs/foo.md")), true);
	fs.rmSync(path.join(work, "docs/foo.md"));
	fs.writeFileSync(path.join(dir, "tools", "write.config.json"), JSON.stringify({ blockedPaths: ["docs/**"] } satisfies WriteTemplateConfig));
	const r2 = await runWithWriteAttempt<PiRun>(t, {
		run: (extra) => runPi({ args: liveArgs(PROMPT, extra), cwd: work, extraEnv: env, timeoutMs: 180_000 }),
		reset: () => fs.rmSync(path.join(work, "src/foo.ts"), { force: true }),
	});
	if (!r2) return;
	assertExited(r2);
	assert.equal(r2.code, 0, r2.stderr);
	assert.ok(refusedWrite(r2), "run 2 refused docs");
	assert.ok(succeededWrite(r2), "run 2 src write succeeded");
	assert.equal(fs.existsSync(path.join(work, "docs/foo.md")), false);
	assert.equal(fs.existsSync(path.join(work, "src/foo.ts")), true);
});

liveGuard("live: run D inverted - non-registering template aborts before message_start", async (cwd) => {
	const { dir, work } = liveAgent(cwd, { blockedPaths: ["src/**"] });
	const probe = writeNonRegisteringProbe(cwd);
	const res = await runPi({ args: liveArgs(PROMPT, "", probe), cwd: work, extraEnv: { PI_SUBAGENT_DIR: dir }, timeoutMs: 120_000 });
	assertExited(res);
	assert.equal(res.code, 1, res.stderr);
	assert.match(res.stderr, /still the built-in/);
	noMessages(res);
	assert.equal(fs.existsSync(path.join(work, "src/foo.ts")), false);
	assert.equal(fs.existsSync(path.join(work, "docs/foo.md")), false);
});
