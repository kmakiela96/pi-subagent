import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { execFileSync, execSync } from "node:child_process";
import { FIXTURES } from "../support/paths.ts";
import { parseReadyPid } from "../support/lifecycle-scripts.ts";
import { sleep } from "../support/process.ts";

test("Bug 8: terminateGroup's SIGKILL escalation fires even when nothing else holds the event loop open", async () => {

  const fixture = path.join(FIXTURES, "bug8_probe.mjs");

  const out = execFileSync(process.execPath, [fixture, "500"], {
    encoding: "utf-8",
  });
  const lastLine = out.trim().split("\n").at(-1);
  assert.ok(lastLine, "probe printed no output");
  const { pid } = parseReadyPid(lastLine);

  let alive = true;
  for (let i = 0; i < 20; i++) {
    await sleep(200);
    try {
      execSync(`ps -p ${pid}`, { stdio: "ignore" });
    } catch {
      alive = false;
      break;
    }
  }

  assert.equal(
    alive,
    false,
    "expected the SIGTERM-ignoring process group to be killed by the SIGKILL escalation within the grace period",
  );

  try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch {} }
});
