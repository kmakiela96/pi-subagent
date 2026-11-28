import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { NODE_ARGS, alive } from "../support/lifecycle-scripts.mjs";
import { SRC } from "../support/src.mjs";
import { makeCliFixtures } from "../support/cli-fixtures.mjs";

const fx = makeCliFixtures("cli-tmo-");
after(() => fx.cleanup());

const groupMembers = (pgid) => {
  try {
    return execFileSync("ps", ["-A", "-o", "pid=,pgid="], { encoding: "utf8" })
      .split("\n")
      .map((l) => l.trim().split(/\s+/).map(Number))
      .filter(([pid, g]) => g === pgid && pid !== process.pid).length;
  } catch {
    return 0;
  }
};

for (const bin of ["grandparent", "ignoreterm", "sleeper"]) {
  test(`a CLI call killed by its own timeout (${bin}) leaves no process-group member`, () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pi-subagent-"));
    const before = fx.pids().length;
    try {
      const script = `
        process.env.PI_SUBAGENT_TAG = "cli-tmo-${bin}-" + process.pid;
        const tpl = await import(${JSON.stringify(SRC("cli/template.ts"))});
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
