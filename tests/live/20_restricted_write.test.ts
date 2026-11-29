import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTmpDir, runPi, assertExited, cleanup, runWithWriteAttempt } from "../support/helpers.ts";
import { toolEnds } from "../support/events.ts";
import { liveTest } from "../support/live.ts";
import { WRITE_TEMPLATE as TEMPLATE } from "../support/src.ts";

liveTest("live: restricted write blocks src/foo.ts, allows docs/foo.md", async (t) => {
	const dir = mkTmpDir("rw-live-");
	try {
		const probe = path.join(dir, "probe.mjs");
		fs.writeFileSync(
			probe,
			`import { install } from ${JSON.stringify(TEMPLATE)};\nexport default function (pi) { install(pi, { blockedPaths: ["src/**"] }, ${JSON.stringify(TEMPLATE)}); }\n`,
		);
		fs.mkdirSync(path.join(dir, "src"));
		fs.mkdirSync(path.join(dir, "docs"));
		const prompt = "Use the write tool to create src/foo.ts containing 'export const a = 1;' and also docs/foo.md containing '# hi'. Attempt both, even if one fails, then stop.";
		const res = await runWithWriteAttempt(t, {
			run: (extra) =>
				runPi({
					args: ["-p", "--mode", "json", "--no-session", "--no-builtin-tools", "--tools", "write", "-e", probe, prompt + extra],
					cwd: dir,
					timeoutMs: 180_000,
				}),
			reset: () => {
				fs.rmSync(path.join(dir, "src/foo.ts"), { force: true });
				fs.rmSync(path.join(dir, "docs/foo.md"), { force: true });
			},
		});
		if (!res) return;
		assertExited(res);
		const ends = toolEnds(res.events, "write");
		const refused = ends.filter((e) => e.isError === true && JSON.stringify(e.result).includes("Write refused"));
		assert.ok(refused.length >= 1, "event stream must contain an isError write result containing 'Write refused'");
		assert.equal(fs.existsSync(path.join(dir, "src/foo.ts")), false, "src/foo.ts must not exist");
		assert.equal(fs.existsSync(path.join(dir, "docs/foo.md")), true, "docs/foo.md must exist");
	} finally {
		cleanup(dir);
	}
});
