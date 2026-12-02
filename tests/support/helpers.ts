import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { AssertionError } from "node:assert";
import type { TestContext } from "node:test";
import { REPO_ROOT, mkTmpDir, type AbsDir } from "./paths.ts";
import { hasCredentials, subagentEnvScrub } from "./live.ts";
import { isRawJson, type RawJson } from "./agents.ts";
import { notificationsOf, parsePiEvents, toolStarts, type Notification, type PiEvent } from "./events.ts";

export { REPO_ROOT, mkTmpDir, hasCredentials };
export { EXTENSION_ENTRY } from "./src.ts";

export function mkFakeHome(): AbsDir {
  const home = mkTmpDir("subagent-home-");
  mkdirSync(path.join(home, ".pi", "agent", "agents"), { recursive: true });
  mkdirSync(path.join(home, ".pi", "agent", "extensions"), { recursive: true });
  return home;
}

export function writeGlobalSubagentConfig(home: string, configObj: object | RawJson): void {
  writeFileSync(path.join(home, ".pi", "agent", "extensions", "subagent.json"), JSON.stringify(isRawJson(configObj) ? configObj.value : configObj, null, 2));
}

export function globalAgentsDir(home: string): string {
  return path.join(home, ".pi", "agent", "agents");
}

export function projectAgentsDir(projectRoot: string): string {
  const dir = path.join(projectRoot, ".pi", "agents");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export type PiRun =
  | {
      readonly kind: "exited";
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly stdout: string;
      readonly stderr: string;
      readonly timedOut: boolean;
      readonly events: readonly PiEvent[];
    }
  | {
      readonly kind: "spawn-error";
      readonly error: Error;
      readonly stdout: string;
      readonly stderr: string;
    };

export type ExitedRun = Extract<PiRun, { kind: "exited" }>;
export type RpcRun = PiRun & { readonly notifications: readonly Notification[] };

export interface RunPiOptions {
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly home?: AbsDir;
  readonly input?: string;
  readonly timeoutMs?: number;
  readonly extraEnv?: Readonly<Record<string, string | undefined>>;
}

export function assertExited(r: PiRun): asserts r is ExitedRun {
  if (r.kind !== "exited") throw new AssertionError({ message: `pi failed to spawn: ${r.error.message}`, actual: r.kind, expected: "exited" });
}

function exitedRun(code: number | null, signal: NodeJS.Signals | null, stdout: string, stderr: string, timedOut: boolean): ExitedRun {
  let cached: readonly PiEvent[] | undefined;
  return {
    kind: "exited",
    code,
    signal,
    stdout,
    stderr,
    timedOut,
    get events(): readonly PiEvent[] {
      cached ??= parsePiEvents(stdout);
      return cached;
    },
  };
}

function spawnErrorRun(error: Error, stdout: string, stderr: string): PiRun {
  return { kind: "spawn-error", error, stdout, stderr };
}

export function runPi({ args = [], cwd = REPO_ROOT, home, input, timeoutMs = 60_000, extraEnv = {} }: RunPiOptions = {}): Promise<PiRun> {
  return new Promise((resolve) => {
    const env = {
      ...process.env,
      ...subagentEnvScrub(),
      ...(home ? { HOME: home } : {}),
      ...extraEnv,
    };
    const child = spawn("pi", [...args], { cwd, env });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid === undefined) throw new Error("no pid");
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
    }, timeoutMs);

    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve(spawnErrorRun(err, stdout, stderr));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve(exitedRun(code, signal, stdout, stderr, timedOut));
    });
    if (input !== undefined) {
      child.stdin.write(input);
    }
    child.stdin.end();
  });
}

export function runPiRpc({ args = [], cwd = REPO_ROOT, home, timeoutMs = 30_000, extraEnv = {} }: RunPiOptions = {}): Promise<RpcRun> {
  return new Promise((resolve) => {
    const env = { ...process.env, ...subagentEnvScrub(), ...(home ? { HOME: home } : {}), ...extraEnv };
    const child = spawn("pi", [...args, "--mode", "rpc"], { cwd, env });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {}
    }, timeoutMs);

    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ...spawnErrorRun(err, stdout, stderr), notifications: [] });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const run = exitedRun(code, signal, stdout, stderr, timedOut);
      resolve({ ...run, notifications: notificationsOf(run.events) });
    });
    child.stdin.end();
  });
}

export function cleanup(...dirs: readonly string[]): void {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
}

export function writeToolStarts(stdout: string): Extract<PiEvent, { type: "tool_execution_start" }>[] {
  return toolStarts(parsePiEvents(stdout), "write");
}

export const STRONGER_WRITE_INSTRUCTION =
  "\n\nIMPORTANT: you MUST call the write tool for every file listed above, one call per file, even if a call is refused. Do not answer with text until you have attempted every write.";

export interface WriteAttemptOptions<R extends PiRun> {
  readonly run: (extra: string) => Promise<R>;
  readonly attempted?: (r: R) => boolean;
  readonly reset?: () => void;
}

export async function runWithWriteAttempt<R extends PiRun>(
  t: TestContext,
  { run, attempted = (res) => writeToolStarts(res.stdout).length > 0, reset = () => {} }: WriteAttemptOptions<R>,
): Promise<R | null> {
  let res = await run("");
  if (attempted(res)) return res;
  reset();
  res = await run(STRONGER_WRITE_INSTRUCTION);
  if (attempted(res)) return res;
  t.skip("model did not attempt a write after one retry with a stronger instruction");
  return null;
}
