import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { parentGone } from "../../extensions/subagent/parent-guard.ts";
import {
  alive,
  trackedParentScript,
  hostSigintParentScript,
  guardSpawningParentScript,
  parseReady,
  parseReadyPid,
  type ParentDeathMode,
} from "../support/lifecycle-scripts.ts";
import { sleep, startNode, waitFor } from "../support/process.ts";

const MODES = ["SIGINT", "SIGTERM", "SIGHUP", "exception", "exit"] as const satisfies readonly ParentDeathMode[];

const SIGNAL_MODES = ["SIGINT", "SIGTERM", "SIGHUP"] as const satisfies readonly (ParentDeathMode & NodeJS.Signals)[];
type SignalMode = (typeof SIGNAL_MODES)[number];

function isSignalMode(mode: ParentDeathMode): mode is SignalMode {
  return SIGNAL_MODES.some((s) => s === mode);
}

for (const mode of MODES) {
  test(`Bug A: parent ${mode} reaps tracked child groups and temp dirs`, async () => {
    const { child, ready, exited } = startNode(trackedParentScript(mode), parseReady);
    const { pid, dir } = await ready;
    assert.ok(alive(pid));
    if (isSignalMode(mode)) child.kill(mode);
    const res = await exited;
    if (isSignalMode(mode)) assert.equal(res.sig, mode, "parent still dies of the signal");
    assert.ok(await waitFor(() => !alive(pid)), "detached grandchild was reaped");
    assert.equal(existsSync(dir), false, "temp dir removed");
  });
}

test("Bug A: an existing SIGINT handler in the host keeps control of process exit", async () => {
  const { child, ready, exited } = startNode(hostSigintParentScript(), parseReady);
  const { pid, dir } = await ready;
  child.kill("SIGINT");
  const res = await exited;
  assert.equal(res.code, 7);
  assert.ok(await waitFor(() => !alive(pid)));
  assert.equal(existsSync(dir), false);
});

test("Bug A: after the parent is SIGKILLed the child guard terminates the child and removes its temp dir", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-subagent-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const { child, ready, exited } = startNode(guardSpawningParentScript(dir), parseReadyPid);
  const { pid } = await ready;
  await sleep(1500);
  assert.ok(alive(pid), "guarded child runs while the parent lives");
  child.kill("SIGKILL");
  await exited;
  assert.ok(await waitFor(() => !alive(pid)), "guarded child exited after parent death");
  assert.equal(existsSync(dir), false, "temp dir removed by the child");
});

test("Bug A: parentGone detects reparenting and a missing pid", () => {
  assert.equal(parentGone(process.ppid), false);
  assert.equal(parentGone(process.ppid, 1), true);
});
