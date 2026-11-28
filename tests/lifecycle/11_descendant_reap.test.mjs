import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { importSrc, WATCHDOG, LIFECYCLE } from "../support/src.mjs";
import {
	NODE_ARGS,
	alive,
	OWN_GROUP_GRANDCHILD,
	ORPHAN_GRANDCHILD,
	LINGERING_ORPHAN,
	trackingParentScript,
	guardedGrandchildParentScript,
	guardedChildScript,
} from "../support/lifecycle-scripts.mjs";

const { terminateGroup } = await importSrc(WATCHDOG);
const { trackChild, untrackChild, sample } = await importSrc(LIFECYCLE);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pgidOf = (pid) => Number(execFileSync("ps", ["-o", "pgid=", "-p", String(pid)]).toString().trim());
const ppidOf = (pid) => Number(execFileSync("ps", ["-o", "ppid=", "-p", String(pid)]).toString().trim());

const spawned = new Set();
const cleanup = () => {
	for (const pid of spawned) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {}
	}
	spawned.clear();
};

async function waitGone(pids, ms = 10000) {
	const end = Date.now() + ms;
	while (Date.now() < end && pids.some(alive)) await sleep(50);
}

async function readPids(child, n) {
	let out = "";
	child.stdout.on("data", (d) => (out += d));
	while (out.split("\n").filter(Boolean).length < n) await sleep(50);
	return out.split("\n").filter(Boolean).map(Number);
}

test("Bug B: terminateGroup kills a TERM-ignoring child and its own-group grandchild", async (t) => {
	t.after(cleanup);
	const child = spawn("bash", ["-c", OWN_GROUP_GRANDCHILD], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
	spawned.add(child.pid);
	const [grand] = await readPids(child, 1);
	spawned.add(grand);
	await sleep(300);
	assert.ok(alive(grand));
	assert.notEqual(pgidOf(grand), child.pid);
	await terminateGroup(child.pid, 1000);
	await waitGone([child.pid, grand]);
	assert.equal(alive(child.pid), false);
	assert.equal(alive(grand), false);
});

// FLAKY: timing-sensitive, has failed once under heavy machine load; passes when rerun alone.
test("Bug B: a grandchild already reparented away from the tree is reaped once seen by the sampler", async (t) => {
	t.after(cleanup);
	const child = spawn("bash", ["-c", LINGERING_ORPHAN], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
	spawned.add(child.pid);
	trackChild(child.pid);
	const [grand] = await readPids(child, 1);
	spawned.add(grand);
	sample();
	await sleep(1500);
	assert.notEqual(ppidOf(grand), child.pid);
	assert.notEqual(pgidOf(grand), child.pid);
	await terminateGroup(child.pid, 1000);
	await waitGone([child.pid, grand]);
	untrackChild(child.pid);
	assert.equal(alive(child.pid), false);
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
	spawned.add(child.pid);
	const [grand] = await readPids(child, 1);
	spawned.add(grand);
	await sleep(500);
	await terminateGroup(child.pid, 1000, tag);
	await waitGone([grand]);
	assert.equal(alive(grand), false);
});

test("Bug A+B: parent SIGTERM escalates to SIGKILL for TERM-ignoring descendants", async (t) => {
	t.after(cleanup);
	const parent = spawn(process.execPath, [...NODE_ARGS, "--input-type=module", "-e", trackingParentScript()], {
		stdio: ["ignore", "pipe", "inherit"],
	});
	let out = "";
	parent.stdout.on("data", (d) => (out += d));
	while (!out.includes("READY ")) await sleep(50);
	const { child, grand } = JSON.parse(out.slice(out.indexOf("READY ") + 6).split("\n")[0]);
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
	parent.stdout.on("data", (d) => (out += d));
	while (!out.includes("GRAND ")) await sleep(50);
	const guardPid = Number(out.match(/CHILD (\d+)/)[1]);
	const [grand, bash] = out.match(/GRAND (\d+) (\d+)/).slice(1).map(Number);
	for (const p of [guardPid, grand, bash]) spawned.add(p);
	await sleep(300);
	parent.kill("SIGKILL");
	const end = Date.now() + 30000;
	while (Date.now() < end && (alive(grand) || alive(bash) || alive(guardPid))) await sleep(200);
	assert.equal(alive(grand), false);
	assert.equal(alive(bash), false);
	assert.equal(alive(guardPid), false);
});

async function startGuarded(parentPid, dir, extraEnv = {}) {
	const child = spawn(process.execPath, [...NODE_ARGS, "--input-type=module", "-e", guardedChildScript()], {
		detached: true,
		stdio: ["ignore", "pipe", "inherit"],
		env: { ...process.env, PI_SUBAGENT_PARENT_PID: String(parentPid), PI_SUBAGENT_TEMP_DIR: dir, ...extraEnv },
	});
	spawned.add(child.pid);
	let out = "";
	child.stdout.on("data", (d) => (out += d));
	while (!out.includes("GRAND ")) await sleep(20);
	const [grand, bash] = out.match(/GRAND (\d+) (\d+)/).slice(1).map(Number);
	spawned.add(grand);
	while (alive(bash)) await sleep(20);
	return { child, grand, bash };
}

test("Bug B: a pi-bash-style command that daemonizes and exits before any sampling is reaped by terminateGroup", async (t) => {
	t.after(cleanup);
	const { mkdtempSync } = await import("node:fs");
	const os = await import("node:os");
	const dir = mkdtempSync(path.join(os.tmpdir(), "pi-subagent-test-"));
	t.after(() => execFileSync("rm", ["-rf", dir]));
	const { child, grand } = await startGuarded(process.pid, dir);
	trackChild(child.pid, undefined, path.join(dir, "sessions"));
	assert.equal(ppidOf(grand), 1, "daemonized command is reparented to init");
	await terminateGroup(child.pid, 1000);
	await waitGone([child.pid, grand]);
	untrackChild(child.pid);
	assert.equal(alive(child.pid), false);
	assert.equal(alive(grand), false);
});

test("Bug B: parent SIGKILL — guard reaps a command that daemonized before any sampling", async (t) => {
	t.after(cleanup);
	const { mkdtempSync } = await import("node:fs");
	const os = await import("node:os");
	const dir = mkdtempSync(path.join(os.tmpdir(), "pi-subagent-test-"));
	t.after(() => execFileSync("rm", ["-rf", dir]));
	const holder = spawn("sleep", ["600"], { stdio: "ignore" });
	spawned.add(holder.pid);
	const { child, grand } = await startGuarded(holder.pid, dir);
	assert.equal(ppidOf(grand), 1);
	holder.kill("SIGKILL");
	const end = Date.now() + 30000;
	while (Date.now() < end && (alive(grand) || alive(child.pid))) await sleep(200);
	assert.equal(alive(grand), false);
	assert.equal(alive(child.pid), false);
});
