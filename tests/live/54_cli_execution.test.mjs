import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after } from "node:test";
import { mkTmpDir, runPi, cleanup } from "../support/helpers.mjs";
import { liveTest } from "../support/live.mjs";
import { RUNTIME } from "../support/src.mjs";
import { makeCliFixtures, cliConfig, writeCliAgent } from "../support/cli-fixtures.mjs";

const fx = makeCliFixtures("cli-live-");
after(() => fx.cleanup());
const SCRUB = { PI_SUBAGENT_PARENT_PID: undefined, PI_SUBAGENT_TEMP_DIR: undefined, PI_SUBAGENT_TAG: undefined };

liveTest("live: a real pi child with a CLI-only agent calls the tool once and gets the argvrec output", async () => {
  const cwd = mkTmpDir("p3cli-exec-");
  try {
    const { dir } = writeCliAgent(path.join(cwd, "agents"), "a", { cliConfigs: { fxcli: cliConfig(fx.argvrec) } });
    const args = ["-p", "--no-session", "--no-extensions", "--no-builtin-tools", "--tools", "fxcli", "-e", RUNTIME, "Call the fxcli tool exactly once with args [\"alpha\",\"--name\",\"beta\"], then reply with the tool output verbatim."];
    const res = await runPi({ args, cwd, timeoutMs: 120_000, extraEnv: { ...SCRUB, PI_SUBAGENT_DIR: dir } });
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const inv = fx.invocations();
    assert.equal(inv.length, 1, JSON.stringify(inv));
    assert.deepEqual(inv[0].argv, ["alpha", "--name", "beta"]);
    assert.match(res.stdout, /recorded 3/);
  } finally {
    cleanup(cwd);
  }
});
