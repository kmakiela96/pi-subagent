import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import os from "node:os";
import { GUARD, NODE_ARGS, alive, trackedParentScript, hostSigintParentScript, guardSpawningParentScript } from "../support/lifecycle-scripts.mjs";

async function waitFor(pred, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return pred();
}

function startNode(script, env = {}) {
  const child = spawn(process.execPath, [...NODE_ARGS, "--input-type=module", "-e", script], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  const ready = new Promise((resolve) => {
    child.stdout.on("data", () => {
      const line = out.split("\n").find((l) => l.startsWith("READY "));
      if (line) resolve(JSON.parse(line.slice(6)));
    });
  });
  const exited = new Promise((resolve) => child.on("exit", (code, sig) => resolve({ code, sig })));
  return { child, ready, exited };
}

for (const mode of ["SIGINT", "SIGTERM", "SIGHUP", "exception", "exit"]) {
  test(`Bug A: parent ${mode} reaps tracked child groups and temp dirs`, async () => {
    const { child, ready, exited } = startNode(trackedParentScript(mode));
    const { pid, dir } = await ready;
    assert.ok(alive(pid));
    if (mode.startsWith("SIG")) child.kill(mode);
    const res = await exited;
    if (mode.startsWith("SIG")) assert.equal(res.sig, mode, "parent still dies of the signal");
    assert.ok(await waitFor(() => !alive(pid)), "detached grandchild was reaped");
    assert.equal(existsSync(dir), false, "temp dir removed");
  });
}

test("Bug A: an existing SIGINT handler in the host keeps control of process exit", async () => {
  const { child, ready, exited } = startNode(hostSigintParentScript());
  const { pid, dir } = await ready;
  child.kill("SIGINT");
  const res = await exited;
  assert.equal(res.code, 7);
  assert.ok(await waitFor(() => !alive(pid)));
  assert.equal(existsSync(dir), false);
});

test("Bug A: after the parent is SIGKILLed the child guard terminates the child and removes its temp dir", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-subagent-"));
  const { child, ready, exited } = startNode(guardSpawningParentScript(dir));
  const { pid } = await ready;
  await new Promise((r) => setTimeout(r, 1500));
  assert.ok(alive(pid), "guarded child runs while the parent lives");
  child.kill("SIGKILL");
  await exited;
  assert.ok(await waitFor(() => !alive(pid)), "guarded child exited after parent death");
  assert.equal(existsSync(dir), false, "temp dir removed by the child");
});

test("Bug A: parentGone detects reparenting and a missing pid", async () => {
  const { parentGone } = await import(GUARD);
  assert.equal(parentGone(process.ppid), false);
  assert.equal(parentGone(process.ppid, 1), true);
});
