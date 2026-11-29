import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { runCli } from "../../extensions/subagent/cli/template.ts";
import { trackedChildCount } from "../../extensions/subagent/process/lifecycle.ts";
import type { TerminateDeps } from "../../extensions/subagent/process/watchdog.ts";
import type { Snapshot } from "../../extensions/subagent/process/tree.ts";
import { makeCliFixtures, cliConfig, pidsOfKind } from "../support/cli-fixtures.ts";
import { sleep } from "../support/process.ts";
import { at } from "../support/at.ts";

const fx = makeCliFixtures("cli-termabort-");
const savedTag = process.env["PI_SUBAGENT_TAG"];
before(() => {
	process.env["PI_SUBAGENT_TAG"] = `cli-termabort-${process.pid}`;
});
after(() => {
	if (savedTag === undefined) delete process.env["PI_SUBAGENT_TAG"];
	else process.env["PI_SUBAGENT_TAG"] = savedTag;
	fx.cleanup();
});

const timers = (): number => process.getActiveResourcesInfo().filter((n) => n === "Timeout").length;

test("late path: terminateGroup that never resolves is abandoned within killGraceMs + 400 ms and not called again", async () => {
	let calls = 0;
	const deps = {
		snapshot: () => {
			calls++;
			return new Promise<Snapshot>(() => {});
		},
		sleep,
	} satisfies TerminateDeps;
	const timeoutMs = 400;
	const killGraceMs = 1000;
	const cfg = cliConfig(fx.ignoreterm, { timeoutMs, killGraceMs });
	const n = trackedChildCount();
	const t0 = Date.now();
	const res = await runCli(fs.realpathSync(fx.ignoreterm), [], fx.dir, cfg, undefined, deps);
	const over = Date.now() - t0 - timeoutMs;
	assert.equal(res.result.timedOut, true);
	assert.ok(over < killGraceMs + 400 + 500, `overhead ${over}`);
	assert.equal(calls, 1);
	await sleep(500);
	assert.equal(calls, 1);
	assert.equal(trackedChildCount(), n);
	const ignoreterms = pidsOfKind(fx, "ignoreterm");
	const pid = at(ignoreterms, ignoreterms.length - 1, "no ignoreterm pid recorded").pid;
	const end = Date.now() + 3000;
	let alive = true;
	while (alive && Date.now() < end) {
		try {
			process.kill(pid, 0);
			await sleep(50);
		} catch {
			alive = false;
		}
	}
	assert.equal(alive, false, "program survived the late hard kill");
});

test("spawn error with an already-aborted signal leaves no timers and nothing tracked", async () => {
	const ctl = new AbortController();
	ctl.abort();
	const cfg = cliConfig(fx.argvrec, { timeoutMs: 60000, killGraceMs: 60000 });
	const n = trackedChildCount();
	const t = timers();
	fs.chmodSync(fx.argvrec, 0o644);
	try {
		await assert.rejects(runCli(fs.realpathSync(fx.argvrec), [], fx.dir, cfg, ctl.signal), /failed to start/);
	} finally {
		fs.chmodSync(fx.argvrec, 0o755);
	}
	await sleep(50);
	assert.equal(timers(), t);
	assert.equal(trackedChildCount(), n);
});

test("normal completion clears timers and untracks the child", async () => {
	const cfg = cliConfig(fx.exitcode, { timeoutMs: 60000, killGraceMs: 60000 });
	const n = trackedChildCount();
	const t = timers();
	await runCli(fs.realpathSync(fx.exitcode), ["0"], fx.dir, cfg);
	await sleep(50);
	assert.equal(timers(), t);
	assert.equal(trackedChildCount(), n);
});
