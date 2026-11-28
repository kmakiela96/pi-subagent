import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { FIXTURES } from "../support/paths.mjs";

test("Bug 8: terminateGroup's SIGKILL escalation fires even when nothing else holds the event loop open", async () => {

  const { execFileSync, execSync } = await import("node:child_process");
  const fixture = path.join(FIXTURES, "bug8_probe.mjs");

  const out = execFileSync(process.execPath, [fixture, "500"], {
    encoding: "utf-8",
  });
  const { pid } = JSON.parse(out.trim().split("\n").pop());

  let alive = true;
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 200));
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
