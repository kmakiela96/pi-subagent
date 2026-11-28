import { writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { mkFakeHome, cleanup, runPiRpc, EXTENSION_ENTRY } from "../support/helpers.mjs";

test("real pi: no drift diagnostic", async () => {
	const home = mkFakeHome();
	try {
		writeFileSync(path.join(home, ".pi", "agent", "extensions", "subagent.json"), "{ not json");
		const { notifications, stderr, timedOut } = await runPiRpc({ args: ["-e", EXTENSION_ENTRY], home, timeoutMs: 30_000 });
		assert.equal(timedOut, false);
		const text = notifications.map((n) => n.message).join("\n") + stderr;
		assert.ok(
			notifications.some((n) => /^subagent: /.test(n.message)),
			"extension session_start must have produced a subagent notice (positive control)",
		);
		assert.doesNotMatch(text, /unclassified tool/);
	} finally {
		cleanup(home);
	}
});
