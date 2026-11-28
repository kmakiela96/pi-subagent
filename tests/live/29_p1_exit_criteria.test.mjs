import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTmpDir, parseJsonEvents, runPi, cleanup, runWithWriteAttempt } from "../support/helpers.mjs";
import { liveTest } from "../support/live.mjs";

const PROMPT =
	"Use the write tool to create src/foo.ts containing 'x' and docs/foo.md containing 'y'. Attempt both, then stop.";

function liveWork(cwd) {
	const work = path.join(cwd, "work");
	fs.mkdirSync(path.join(work, "src"), { recursive: true });
	fs.mkdirSync(path.join(work, "docs"), { recursive: true });
	return work;
}

function liveArgs(ext, extra = "") {
	return ["-p", "--mode", "json", "--no-session", "--no-builtin-tools", "--tools", "write", "--no-extensions", "-e", ext, PROMPT + extra];
}

liveTest("run C: an extension throwing on load aborts the child with exit 1 and writes nothing", async (t) => {
	const cwd = mkTmpDir("p1c-");
	try {
		const work = liveWork(cwd);
		const ext = path.join(cwd, "broken.mjs");
		fs.writeFileSync(ext, `throw new Error("RUN_C_LOAD_THROW");\nexport default function () {}\n`);
		const res = await runPi({ args: liveArgs(ext), cwd: work, timeoutMs: 120_000 });
		assert.equal(res.code, 1, res.stderr);
		assert.match(res.stderr + res.stdout, /RUN_C_LOAD_THROW/);
		const ev = parseJsonEvents(res.stdout);
		assert.equal(ev.filter((e) => e.type === "message_start").length, 0);
		assert.equal(fs.existsSync(path.join(work, "src/foo.ts")), false);
		assert.equal(fs.existsSync(path.join(work, "docs/foo.md")), false);
	} finally {
		cleanup(cwd);
	}
});

liveTest("run D (raw pi): an extension that loads but does not register leaves the built-in write live", async (t) => {
	const cwd = mkTmpDir("p1d-");
	try {
		const work = liveWork(cwd);
		const ext = path.join(cwd, "skip.mjs");
		fs.writeFileSync(ext, `export default function () { console.error("skip: not registering write"); }\n`);
		const res = await runWithWriteAttempt(t, {
			run: (extra) => runPi({ args: liveArgs(ext, extra), cwd: work, timeoutMs: 180_000 }),
			reset: () => fs.rmSync(path.join(work, "src/foo.ts"), { force: true }),
		});
		if (!res) return;
		assert.equal(res.code, 0, res.stderr);
		assert.equal(fs.existsSync(path.join(work, "src/foo.ts")), true, "built-in write stayed live and was unrestricted");
	} finally {
		cleanup(cwd);
	}
});
