import test, { after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { GUARD, LIFECYCLE, NODE_ARGS, alive, parseReadyPid } from "../support/lifecycle-scripts.ts";
import { SRC, SRC_FILES } from "../support/src.ts";
import { makeCliFixtures, findKind } from "../support/cli-fixtures.ts";
import { sleep, waitFor } from "../support/process.ts";

const fx = makeCliFixtures("cli-death-");
after(() => fx.cleanup());

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGKILL"] as const satisfies readonly NodeJS.Signals[];

function childScript(bin: string, tmp: string, tag: string, parentPid: number): string {
  return `
    process.env.PI_SUBAGENT_PARENT_PID = ${JSON.stringify(String(parentPid))};
    process.env.PI_SUBAGENT_TEMP_DIR = ${JSON.stringify(tmp)};
    process.env.PI_SUBAGENT_TAG = ${JSON.stringify(tag)};
    const guard = (await import(${JSON.stringify(GUARD)})).default;
    guard();
    const { runCli } = await import(${JSON.stringify(SRC(SRC_FILES.CLI_TEMPLATE))});
    await runCli(${JSON.stringify(bin)}, [], ${JSON.stringify(fx.dir)}, { binary: ${JSON.stringify(bin)}, subcommands: {}, timeoutMs: 300000 });
  `;
}

function parentScript(bin: string, tmp: string, tag: string): string {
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

for (const sig of SIGNALS) {
  test(`parent ${sig} during a long CLI call leaves no pi child, CLI program or grandchild`, async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pi-subagent-"));
    const tag = `cli-death-${process.pid}-${sig}`;
    const before = fx.pids().length;
    const parent = spawn(process.execPath, [...NODE_ARGS, "--input-type=module", "-e", parentScript(fx.grandparent, tmp, tag)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    parent.stdout.on("data", (d: Buffer) => (out += d));
    const exited = new Promise((r) => parent.on("exit", r));
    try {
      assert.ok(await waitFor(() => out.includes("READY "), 15000), "parent ready");
      const readyLine = out.split("\n").find((l) => l.startsWith("READY "));
      assert.ok(readyLine, "READY line");
      const childPid = parseReadyPid(readyLine.slice(6)).pid;
      assert.ok(await waitFor(() => fx.pids().slice(before).some((p) => p.kind === "grandchild"), 15000), "grandchild running");
      const mine = fx.pids().slice(before);
      const cliRecord = findKind(mine, "grandparent");
      const gcRecord = findKind(mine, "grandchild");
      assert.ok(cliRecord && gcRecord, "fixture recorded the CLI program and its grandchild");
      const cli = cliRecord.pid;
      const gc = gcRecord.pid;
      assert.ok(alive(childPid) && alive(cli) && alive(gc));
      await sleep(1500);
      parent.kill(sig);
      await exited;
      assert.ok(await waitFor(() => !alive(childPid) && !alive(cli) && !alive(gc), 15000), `left behind: child=${alive(childPid)} cli=${alive(cli)} grandchild=${alive(gc)}`);
    } finally {
      parent.kill("SIGKILL");
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}
