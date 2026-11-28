import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { alive } from "../support/lifecycle-scripts.mjs";
import { EXTENSION_ENTRY, mkTmpDir, hasCredentials } from "../support/helpers.mjs";
import { makeCliFixtures, cliConfig, writeCliAgent } from "../support/cli-fixtures.mjs";

const fx = makeCliFixtures("cli-realdeath-");
after(() => fx.cleanup());

async function waitFor(pred, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return pred();
}

function descendants(root) {
  const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" })
    .split("\n")
    .map((l) => l.trim().split(/\s+/).map(Number))
    .filter((r) => r.length === 2 && r.every(Number.isFinite));
  const found = new Set();
  let frontier = [root];
  while (frontier.length) {
    const next = [];
    for (const [pid, ppid] of rows) if (frontier.includes(ppid) && !found.has(pid)) (found.add(pid), next.push(pid));
    frontier = next;
  }
  return [...found];
}

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP", "SIGKILL"]) {
  test(`real pi: parent ${sig} during a long CLI call reaps the child pi, the CLI program and its grandchild`, async (t) => {
    if (!hasCredentials()) return t.skip("no credentials detected");
    const root = mkTmpDir("p3cli-realdeath-");
    const before = fx.pids().length;
    let parent;
    try {
      const agentDir = path.join(root, "agentdir");
      fs.mkdirSync(agentDir, { recursive: true });
      const real = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
      for (const f of ["auth.json", "models.json", "settings.json"]) {
        try {
          fs.copyFileSync(path.join(real, f), path.join(agentDir, f));
        } catch {}
      }
      writeCliAgent(path.join(agentDir, "agents"), "cli-death", { cliConfigs: { fxcli: cliConfig(fx.grandparent, { timeoutMs: 120000 }) } });
      const prompt =
        'Call the subagent tool exactly once with agentScope "user", agent "cli-death" and task "Call the fxcli tool once with an empty args array and report the result." Then reply DONE.';
      parent = spawn("pi", ["-p", "--mode", "json", "--no-session", "--no-extensions", "--tools", "subagent", "-e", EXTENSION_ENTRY, prompt], {
        cwd: root,
        detached: true,
        stdio: "ignore",
        env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_SUBAGENT_PARENT_PID: undefined, PI_SUBAGENT_TEMP_DIR: undefined, PI_SUBAGENT_TAG: undefined, PI_SUBAGENT_DIR: undefined },
      });
      const exited = new Promise((r) => parent.on("exit", r));
      assert.ok(await waitFor(() => fx.pids().slice(before).some((p) => p.kind === "grandchild"), 120_000), "model never started the CLI call");
      const mine = fx.pids().slice(before);
      const cli = mine.find((p) => p.kind === "grandparent").pid;
      const gc = mine.find((p) => p.kind === "grandchild").pid;
      const tree = descendants(parent.pid);
      assert.ok(tree.includes(cli) && tree.includes(gc), `CLI program and grandchild are not under the parent pi: ${tree}`);
      const piChildren = tree.filter((p) => p !== cli && p !== gc);
      assert.ok(piChildren.length >= 1, "no child pi found");
      await new Promise((r) => setTimeout(r, 1500));
      parent.kill(sig);
      await exited;
      const all = [...tree];
      assert.ok(
        await waitFor(() => all.every((p) => !alive(p)), 30_000),
        `left behind: ${all.filter((p) => alive(p))} (cli=${cli} grandchild=${gc})`,
      );
    } finally {
      try {
        if (parent) process.kill(-parent.pid, "SIGKILL");
      } catch {}
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}
