import test, { after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { GUARD, LIFECYCLE, NODE_ARGS, alive } from "../support/lifecycle-scripts.mjs";
import { SRC } from "../support/src.mjs";
import { makeCliFixtures } from "../support/cli-fixtures.mjs";

const fx = makeCliFixtures("cli-death-");
after(() => fx.cleanup());

async function waitFor(pred, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return pred();
}

function childScript(bin, tmp, tag, parentPid) {
  return `
    process.env.PI_SUBAGENT_PARENT_PID = ${JSON.stringify(String(parentPid))};
    process.env.PI_SUBAGENT_TEMP_DIR = ${JSON.stringify(tmp)};
    process.env.PI_SUBAGENT_TAG = ${JSON.stringify(tag)};
    const guard = (await import(${JSON.stringify(GUARD)})).default;
    guard();
    const { runCli } = await import(${JSON.stringify(SRC("cli/template.ts"))});
    await runCli(${JSON.stringify(bin)}, [], ${JSON.stringify(fx.dir)}, { binary: ${JSON.stringify(bin)}, subcommands: {}, timeoutMs: 300000 });
  `;
}

function parentScript(bin, tmp, tag) {
  return `
    import { spawn } from "node:child_process";
    const { trackChild } = await import(${JSON.stringify(LIFECYCLE)});
    const c = spawn(process.execPath, ${JSON.stringify([...NODE_ARGS, "--input-type=module", "-e"])}.concat([(${JSON.stringify(childScript(bin, tmp, tag, 0))}).replace('"0"', JSON.stringify(String(process.pid)))]), {
      detached: true, stdio: ["ignore", "inherit", "inherit"],
    });
    trackChild(c.pid, ${JSON.stringify(tag)}, ${JSON.stringify(path.join(tmp, "sessions"))});
    console.log("READY " + JSON.stringify({ pid: c.pid }));
    setInterval(() => {}, 1000);
  `;
}

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP", "SIGKILL"]) {
  test(`parent ${sig} during a long CLI call leaves no pi child, CLI program or grandchild`, async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pi-subagent-"));
    const tag = `cli-death-${process.pid}-${sig}`;
    const before = fx.pids().length;
    const parent = spawn(process.execPath, [...NODE_ARGS, "--input-type=module", "-e", parentScript(fx.grandparent, tmp, tag)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    parent.stdout.on("data", (d) => (out += d));
    const exited = new Promise((r) => parent.on("exit", r));
    try {
      assert.ok(await waitFor(() => out.includes("READY ")), "parent ready");
      const childPid = JSON.parse(out.split("\n").find((l) => l.startsWith("READY ")).slice(6)).pid;
      assert.ok(await waitFor(() => fx.pids().slice(before).some((p) => p.kind === "grandchild")), "grandchild running");
      const mine = fx.pids().slice(before);
      const cli = mine.find((p) => p.kind === "grandparent").pid;
      const gc = mine.find((p) => p.kind === "grandchild").pid;
      assert.ok(alive(childPid) && alive(cli) && alive(gc));
      await new Promise((r) => setTimeout(r, 1500));
      parent.kill(sig);
      await exited;
      assert.ok(await waitFor(() => !alive(childPid) && !alive(cli) && !alive(gc)), `left behind: child=${alive(childPid)} cli=${alive(cli)} grandchild=${alive(gc)}`);
    } finally {
      parent.kill("SIGKILL");
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}
