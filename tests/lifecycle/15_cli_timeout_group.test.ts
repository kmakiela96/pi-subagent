import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { NODE_ARGS, alive } from "../support/lifecycle-scripts.ts";
import { SRC, SRC_FILES } from "../support/src.ts";
import { makeCliFixtures, type FixtureName } from "../support/cli-fixtures.ts";

const fx = makeCliFixtures("cli-tmo-");
after(() => fx.cleanup());

const BINARIES = ["grandparent", "ignoreterm", "sleeper"] as const satisfies readonly FixtureName[];

const groupMembers = (pgid: number): number => {
  try {
    return execFileSync("ps", ["-A", "-o", "pid=,pgid="], { encoding: "utf8" })
      .split("\n")
      .map((l) => l.trim().split(/\s+/).map(Number))
      .filter(([pid, g]) => g === pgid && pid !== process.pid).length;
  } catch {
    return 0;
  }
};

for (const bin of BINARIES) {
  test(`a CLI call killed by its own timeout (${bin}) leaves no process-group member`, () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pi-subagent-"));
    const before = fx.pids().length;
    try {
      const script = `
        process.env.PI_SUBAGENT_TAG = "cli-tmo-${bin}-" + process.pid;
        const tpl = await import(${JSON.stringify(SRC(SRC_FILES.CLI_TEMPLATE))});
        const fs = await import("node:fs");
        const tools = [];
        tpl.installCliTool({ registerTool: (t) => tools.push(t), on() {} }, "fx", { binary: ${JSON.stringify(fx[bin])}, subcommands: { "": { positionals: { min: 0, max: 2 } } }, timeoutMs: 1000, killGraceMs: 1000 }, fs.realpathSync(${JSON.stringify(fx[bin])}));
        const out = await tools[0].execute("id", { args: [] }, undefined, undefined, { cwd: ${JSON.stringify(fx.dir)} });
        console.log("RESULT " + JSON.stringify(out.content[0].text));
      `;
      const r = spawnSync(process.execPath, [...NODE_ARGS, "--input-type=module", "-e", script], { encoding: "utf8", timeout: 30000 });
      assert.match(r.stdout, /timeout after 1000 ms/, r.stdout + r.stderr);
      const mine = fx.pids().slice(before);
      assert.ok(mine.length >= 1, "fixture recorded its pids");
      for (const rec of mine) {
        assert.ok(!alive(rec.pid), `${rec.kind} ${rec.pid} still alive`);
        assert.equal(groupMembers(rec.pid), 0, `process group ${rec.pid} still has members`);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}
