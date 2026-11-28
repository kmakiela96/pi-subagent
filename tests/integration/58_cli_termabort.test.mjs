import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { importSrc } from "../support/src.mjs";
import { makeCliFixtures, cliConfig } from "../support/cli-fixtures.mjs";

const tpl = await importSrc("cli/template.ts");
const lifecycle = await importSrc("process/lifecycle.ts");
const fx = makeCliFixtures("cli-termabort-");
const savedTag = process.env.PI_SUBAGENT_TAG;
before(() => {
	process.env.PI_SUBAGENT_TAG = `cli-termabort-${process.pid}`;
});
after(() => {
	if (savedTag === undefined) delete process.env.PI_SUBAGENT_TAG;
	else process.env.PI_SUBAGENT_TAG = savedTag;
	fx.cleanup();
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const timers = () => process.getActiveResourcesInfo().filter((n) => n === "Timeout").length;

test("late path: terminateGroup that never resolves is abandoned within killGraceMs + 400 ms and not called again", async () => {
	let calls = 0;
	const deps = {
		snapshot: () => {
			calls++;
			return new Promise(() => {});
		},
		sleep,
	};
	const timeoutMs = 400;
	const killGraceMs = 1000;
	const cfg = cliConfig(fx.ignoreterm, { timeoutMs, killGraceMs });
	const n = lifecycle.trackedChildCount();
	const t0 = Date.now();
	const res = await tpl.runCli(fs.realpathSync(fx.ignoreterm), [], fx.dir, cfg, undefined, deps);
	const over = Date.now() - t0 - timeoutMs;
	assert.equal(res.result.timedOut, true);
	assert.ok(over < killGraceMs + 400 + 500, `overhead ${over}`);
	assert.equal(calls, 1);
	await sleep(500);
	assert.equal(calls, 1);
	assert.equal(lifecycle.trackedChildCount(), n);
	const pid = fx.pids().filter((p) => p.kind === "ignoreterm").at(-1).pid;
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
	const n = lifecycle.trackedChildCount();
	const t = timers();
	fs.chmodSync(fx.argvrec, 0o644);
	try {
		await assert.rejects(tpl.runCli(fs.realpathSync(fx.argvrec), [], fx.dir, cfg, ctl.signal), /failed to start/);
	} finally {
		fs.chmodSync(fx.argvrec, 0o755);
	}
	await sleep(50);
	assert.equal(timers(), t);
	assert.equal(lifecycle.trackedChildCount(), n);
});

test("normal completion clears timers and untracks the child", async () => {
	const cfg = cliConfig(fx.exitcode, { timeoutMs: 60000, killGraceMs: 60000 });
	const n = lifecycle.trackedChildCount();
	const t = timers();
	await tpl.runCli(fs.realpathSync(fx.exitcode), ["0"], fx.dir, cfg);
	await sleep(50);
	assert.equal(timers(), t);
	assert.equal(lifecycle.trackedChildCount(), n);
});
