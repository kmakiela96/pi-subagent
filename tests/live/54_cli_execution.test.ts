import assert from "node:assert/strict";
import * as path from "node:path";
import { after } from "node:test";
import { mkTmpDir, runPi, assertExited, cleanup } from "../support/helpers.ts";
import { liveTest, SUBAGENT_ENV_SCRUB as SCRUB } from "../support/live.ts";
import { RUNTIME } from "../support/src.ts";
import { makeCliFixtures, cliConfig, writeCliAgent } from "../support/cli-fixtures.ts";
import { at } from "../support/at.ts";

const fx = makeCliFixtures("cli-live-");
after(() => fx.cleanup());

liveTest("live: a real pi child with a CLI-only agent calls the tool once and gets the argvrec output", async () => {
  const cwd = mkTmpDir("p3cli-exec-");
  try {
    const { dir } = writeCliAgent(path.join(cwd, "agents"), "a", { cliConfigs: { fxcli: cliConfig(fx.argvrec) } });
    const args = ["-p", "--no-session", "--no-extensions", "--no-builtin-tools", "--tools", "fxcli", "-e", RUNTIME, "Call the fxcli tool exactly once with args [\"alpha\",\"--name\",\"beta\"], then reply with the tool output verbatim."];
    const res = await runPi({ args, cwd, timeoutMs: 120_000, extraEnv: { ...SCRUB, PI_SUBAGENT_DIR: dir } });
    assertExited(res);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const inv = fx.invocations();
    assert.equal(inv.length, 1, JSON.stringify(inv));
    assert.deepEqual<readonly string[]>(at(inv, 0).argv, ["alpha", "--name", "beta"]);
    assert.match(res.stdout, /recorded 3/);
  } finally {
    cleanup(cwd);
  }
});
