import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { spawn, execFileSync } from "node:child_process";
import type { Readable } from "node:stream";
import { terminateGroup } from "../../extensions/subagent/process/watchdog.ts";
import { trackChild, untrackChild, sample } from "../../extensions/subagent/process/lifecycle.ts";
import {
	NODE_ARGS,
	alive,
	OWN_GROUP_GRANDCHILD,
	ORPHAN_GRANDCHILD,
	LINGERING_ORPHAN,
	trackingParentScript,
	guardedGrandchildParentScript,
	guardedChildScript,
	parseReadyTracking,
} from "../support/lifecycle-scripts.ts";
import { pidOf, sleep, waitFor } from "../support/process.ts";

const psNumber = (field: string, pid: number): number => Number(execFileSync("ps", ["-o", `${field}=`, "-p", String(pid)]).toString().trim());
const pgidOf = (pid: number): number => psNumber("pgid", pid);
const ppidOf = (pid: number): number => psNumber("ppid", pid);

function numbersIn(text: string, pattern: RegExp): number[] {
	const m = pattern.exec(text);
	assert.ok(m, `${pattern} did not match: ${text}`);
	return m.slice(1).map(Number);
}

const spawned = new Set<number>();
const cleanup = (): void => {
	for (const pid of spawned) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {}
	}
	spawned.clear();
};

async function waitGone(pids: readonly number[], ms = 10000): Promise<void> {
	await waitFor(() => !pids.some(alive), ms);
}

async function readPids(child: { readonly stdout: Readable }, n: number, ms = 10000): Promise<number[]> {
	let out = "";
	child.stdout.on("data", (d: Buffer) => (out += d));
	const lines = (): string[] => out.split("\n").filter(Boolean);
	assert.ok(await waitFor(() => lines().length >= n, ms), `timed out waiting for ${n} pids; got: ${out}`);
	return lines().map((l) => {
		const v = Number(l);
		assert.ok(Number.isFinite(v), `not a pid: ${l}`);
		return v;
	});
}

test("Bug B: terminateGroup kills a TERM-ignoring child and its own-group grandchild", async (t) => {
	t.after(cleanup);
	const child = spawn("bash", ["-c", OWN_GROUP_GRANDCHILD], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
	const childPid = pidOf(child);
	spawned.add(childPid);
	const [grand] = await readPids(child, 1);
	assert.ok(grand !== undefined);
	spawned.add(grand);
	await sleep(300);
	assert.ok(alive(grand));
	assert.notEqual(pgidOf(grand), childPid);
	await terminateGroup(childPid, 1000);
	await waitGone([childPid, grand]);
	assert.equal(alive(childPid), false);
	assert.equal(alive(grand), false);
});

// FLAKY: timing-sensitive, has failed once under heavy machine load; passes when rerun alone.
test("Bug B: a grandchild already reparented away from the tree is reaped once seen by the sampler", async (t) => {
	t.after(cleanup);
	const child = spawn("bash", ["-c", LINGERING_ORPHAN], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
	const childPid = pidOf(child);
	spawned.add(childPid);
	trackChild(childPid);
	const [grand] = await readPids(child, 1);
	assert.ok(grand !== undefined);
	spawned.add(grand);
	sample();
	await sleep(1500);
	assert.notEqual(ppidOf(grand), childPid);
	assert.notEqual(pgidOf(grand), childPid);
	await terminateGroup(childPid, 1000);
	await waitGone([childPid, grand]);
	untrackChild(childPid);
	assert.equal(alive(childPid), false);
	assert.equal(alive(grand), false, "orphaned own-group grandchild must not survive");
});

test("Bug B: a tagged orphan never seen by the sampler is still found by its tag", async (t) => {
	t.after(cleanup);
	const tag = `test-${process.pid}-${Date.now()}`;
	const child = spawn("bash", ["-c", ORPHAN_GRANDCHILD.replace("sleep 600", "node -e 'setInterval(()=>{},1e3)'")], {
		detached: true,
		stdio: ["ignore", "pipe", "ignore"],
		env: { ...process.env, PI_SUBAGENT_TAG: tag },
	});
	const childPid = pidOf(child);
	spawned.add(childPid);
	const [grand] = await readPids(child, 1);
	assert.ok(grand !== undefined);
	spawned.add(grand);
	await sleep(500);
	await terminateGroup(childPid, 1000, tag);
	await waitGone([grand]);
	assert.equal(alive(grand), false);
});

test("Bug A+B: parent SIGTERM escalates to SIGKILL for TERM-ignoring descendants", async (t) => {
	t.after(cleanup);
	const parent = spawn(process.execPath, [...NODE_ARGS, "--input-type=module", "-e", trackingParentScript()], {
		stdio: ["ignore", "pipe", "inherit"],
	});
	let out = "";
	parent.stdout.on("data", (d: Buffer) => (out += d));
	assert.ok(await waitFor(() => out.includes("READY "), 10000), `timed out waiting for READY; got: ${out}`);
	const payload = out.slice(out.indexOf("READY ") + 6).split("\n")[0];
	assert.ok(payload !== undefined);
	const { child, grand } = parseReadyTracking(payload);
	spawned.add(child);
	spawned.add(grand);
	await sleep(300);
	parent.kill("SIGTERM");
	await new Promise((r) => parent.on("exit", r));
	await sleep(300);
	assert.equal(alive(child), false);
	assert.equal(alive(grand), false);
});

test("Bug A+B: parent SIGKILL — parent-guard kills TERM-ignoring own-group descendants", async (t) => {
	t.after(cleanup);
	const parent = spawn(process.execPath, [...NODE_ARGS, "--input-type=module", "-e", guardedGrandchildParentScript()], {
		stdio: ["ignore", "pipe", "inherit"],
	});
	let out = "";
	parent.stdout.on("data", (d: Buffer) => (out += d));
	assert.ok(await waitFor(() => out.includes("GRAND "), 10000), `timed out waiting for GRAND; got: ${out}`);
	const [guardPid] = numbersIn(out, /CHILD (\d+)/);
	const [grand, bash] = numbersIn(out, /GRAND (\d+) (\d+)/);
	assert.ok(guardPid !== undefined && grand !== undefined && bash !== undefined);
	for (const p of [guardPid, grand, bash]) spawned.add(p);
	await sleep(300);
	parent.kill("SIGKILL");
	await waitFor(() => !(alive(grand) || alive(bash) || alive(guardPid)), 30000);
	assert.equal(alive(grand), false);
	assert.equal(alive(bash), false);
	assert.equal(alive(guardPid), false);
});

async function startGuarded(parentPid: number, dir: string, extraEnv: Readonly<Record<string, string>> = {}) {
	const child = spawn(process.execPath, [...NODE_ARGS, "--input-type=module", "-e", guardedChildScript()], {
		detached: true,
		stdio: ["ignore", "pipe", "inherit"],
		env: { ...process.env, PI_SUBAGENT_PARENT_PID: String(parentPid), PI_SUBAGENT_TEMP_DIR: dir, ...extraEnv },
	});
	spawned.add(pidOf(child));
	let out = "";
	child.stdout.on("data", (d: Buffer) => (out += d));
	assert.ok(await waitFor(() => out.includes("GRAND "), 10000), `timed out waiting for GRAND; got: ${out}`);
	const [grand, bash] = numbersIn(out, /GRAND (\d+) (\d+)/);
	assert.ok(grand !== undefined && bash !== undefined);
	spawned.add(grand);
	assert.ok(await waitFor(() => !alive(bash), 10000), "guarded bash did not exit");
	return { child, childPid: pidOf(child), grand, bash };
}

test("Bug B: a pi-bash-style command that daemonizes and exits before any sampling is reaped by terminateGroup", async (t) => {
	t.after(cleanup);
	const dir = mkdtempSync(path.join(os.tmpdir(), "pi-subagent-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const { childPid, grand } = await startGuarded(process.pid, dir);
	trackChild(childPid, undefined, path.join(dir, "sessions"));
	assert.equal(ppidOf(grand), 1, "daemonized command is reparented to init");
	await terminateGroup(childPid, 1000);
	await waitGone([childPid, grand]);
	untrackChild(childPid);
	assert.equal(alive(childPid), false);
	assert.equal(alive(grand), false);
});

test("Bug B: parent SIGKILL — guard reaps a command that daemonized before any sampling", async (t) => {
	t.after(cleanup);
	const dir = mkdtempSync(path.join(os.tmpdir(), "pi-subagent-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const holder = spawn("sleep", ["600"], { stdio: "ignore" });
	const holderPid = pidOf(holder);
	spawned.add(holderPid);
	const { childPid, grand } = await startGuarded(holderPid, dir);
	assert.equal(ppidOf(grand), 1);
	holder.kill("SIGKILL");
	await waitFor(() => !(alive(grand) || alive(childPid)), 30000);
	assert.equal(alive(grand), false);
	assert.equal(alive(childPid), false);
});
