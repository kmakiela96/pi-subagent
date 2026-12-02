import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { budgetDirPrefix, budgetSocketPath, budgetSocketRoot } from "../../extensions/subagent/process/budget-paths.ts";
import { GUARD, LIFECYCLE, alive, parseReady } from "../support/lifecycle-scripts.ts";
import { nestingEnv } from "../support/nested-context.ts";
import { startNode, waitFor } from "../support/process.ts";

function dispatcherScript(): string {
  return `
    import { spawn } from "node:child_process";
    import { mkdtempSync } from "node:fs";
    import path from "node:path";
    const { trackChild, trackTempDir, trackTeardown } = await import(${JSON.stringify(LIFECYCLE)});
    if (process.env.PI_SUBAGENT_NESTING) process.on("SIGTERM", () => process.exit(143));
    const before = process.listeners("SIGTERM").length;
    (await import(${JSON.stringify(GUARD)})).default();
    const sleeper = spawn("sleep", ["600"], { detached: true, stdio: "ignore" });
    trackChild(sleeper.pid);
    const dir = mkdtempSync(path.join(process.env.TREE_ROOT, "pi-subagent-"));
    trackTempDir(dir);
    if (process.env.TEARDOWN_THROWS) trackTeardown(() => { throw new Error("teardown failed"); });
    const after = process.listeners("SIGTERM").length;
    console.log("READY " + JSON.stringify({ pid: sleeper.pid, dir, self: process.pid, before, after }));
    setInterval(() => {}, 1000);
  `;
}

interface Ready {
  readonly pid: number;
  readonly dir: string;
  readonly self: number;
  readonly before: number;
  readonly after: number;
}

function parse(payload: string): Ready {
  const base = parseReady(payload);
  const rec: unknown = JSON.parse(payload);
  const num = (k: string): number => {
    const v: unknown = typeof rec === "object" && rec !== null ? Reflect.get(rec, k) : undefined;
    if (typeof v !== "number") throw new Error(`${k} missing`);
    return v;
  };
  return { ...base, self: num("self"), before: num("before"), after: num("after") };
}

function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    return;
  }
}

function guarded(t: test.TestContext, env: Record<string, string>, holder?: ReturnType<typeof startNode<{ pid: number }>>) {
  const root = mkdtempSync(path.join("/tmp", "pi-n7h-"));
  const started = startNode(dispatcherScript(), parse, { TREE_ROOT: root, ...env });
  t.after(async () => {
    const r = await started.ready.catch(() => undefined);
    if (r) killGroup(r.pid);
    started.child.kill("SIGKILL");
    holder?.child.kill("SIGKILL");
    await started.exited;
    rmSync(root, { recursive: true, force: true });
  });
  return started;
}

function startHolder(t: test.TestContext) {
  const holder = startNode(`console.log("READY " + JSON.stringify({ pid: process.pid })); setInterval(() => {}, 1000);`, (p) => ({ pid: Number(JSON.parse(p).pid) }));
  t.after(() => {
    holder.child.kill("SIGKILL");
  });
  return holder;
}

function ownerShapedDir(t: test.TestContext, namePid: number, suffix: string): string {
  const dir = path.join(budgetSocketRoot(namePid), `${budgetDirPrefix(namePid)}${suffix}`);
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  writeFileSync(budgetSocketPath(dir), "");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("nested handler order: SIGTERM from the parent reaps own children once and still exits with the signal", async (t) => {
  const { ready, exited } = guarded(t, { PI_SUBAGENT_PARENT_PID: String(process.pid) });
  const r = await ready;
  assert.equal(r.after - r.before, 1, "only the lifecycle installs a SIGTERM handler; the guard adds none");
  process.kill(r.self, "SIGTERM");
  assert.equal((await exited).sig, "SIGTERM");
  assert.ok(await waitFor(() => !alive(r.pid)), "tracked child killed before exit");
  assert.equal(existsSync(r.dir), false);
});

test("non-nested guard: parent death reaps, exits with SIGTERM and removes no budget-shaped directory", async (t) => {
  const holder = startHolder(t);
  const hp = (await holder.ready).pid;
  const decoy = ownerShapedDir(t, hp, "decoy1");
  const { ready, exited } = guarded(t, { PI_SUBAGENT_PARENT_PID: String(hp) }, holder);
  const r = await ready;
  holder.child.kill("SIGKILL");
  assert.equal((await exited).sig, "SIGTERM");
  assert.ok(await waitFor(() => !alive(r.pid)), "tracked child killed");
  assert.equal(existsSync(r.dir), false);
  assert.ok(existsSync(decoy), "directory not announced through a nesting context survives");
});

test("guard with a throwing teardown still reaps and exits with SIGTERM", async (t) => {
  const holder = startHolder(t);
  const hp = (await holder.ready).pid;
  const { ready, exited } = guarded(t, { PI_SUBAGENT_PARENT_PID: String(hp), TEARDOWN_THROWS: "1" }, holder);
  const r = await ready;
  holder.child.kill("SIGKILL");
  assert.equal((await exited).sig, "SIGTERM");
  assert.ok(await waitFor(() => !alive(r.pid)), "tracked child killed");
});

test("nested guard: a forged budget path naming another owner deletes nothing, the guard still reaps and exits", async (t) => {
  const holder = startHolder(t);
  const hp = (await holder.ready).pid;
  const foreign = ownerShapedDir(t, hp + 1, "forged");
  const tag = `forged-${hp}`;
  const env = nestingEnv({ parentPid: hp, tag, budget: { socketPath: budgetSocketPath(foreign), token: "ab".repeat(16) } });
  const { ready, exited } = guarded(t, env, holder);
  const r = await ready;
  holder.child.kill("SIGKILL");
  const res = await exited;
  assert.ok(res.code === 143 || res.sig === "SIGTERM", `guard exited by ${res.code}/${res.sig}`);
  assert.ok(await waitFor(() => !alive(r.pid)), "tracked child killed");
  assert.ok(existsSync(foreign), "a directory owned by another pid survives");
  assert.ok(existsSync(budgetSocketPath(foreign)));
});
