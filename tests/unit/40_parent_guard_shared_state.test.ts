import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { importSrc, SRC_FILES } from "../support/src.ts";

type Guard = typeof import("../../extensions/subagent/parent-guard.ts");

test("parent-guard loaded twice shares one spawn-tracking set", async () => {
	const first = await importSrc<Guard>(SRC_FILES.GUARD, "?load=1");
	const second = await importSrc<Guard>(SRC_FILES.GUARD, "?load=2");
	assert.notEqual(first.recordSpawns, second.recordSpawns);
	const a = first.recordSpawns(undefined);
	const b = second.recordSpawns(undefined);
	assert.equal(a, b);
	const child = spawn(process.execPath, ["-e", ""]);
	await new Promise((resolve) => child.once("exit", resolve));
	assert.ok(child.pid !== undefined);
	assert.ok(a.has(child.pid));
	assert.equal(a.size, b.size);
});
