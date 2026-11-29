import { spawn, type ChildProcess } from "node:child_process";

export const NODE_ARGS: readonly string[] = ["--no-warnings"];

export function pidOf(child: ChildProcess): number {
  if (typeof child.pid !== "number") throw new Error("spawned child has no pid");
  return child.pid;
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function waitFor(pred: () => boolean, ms = 8000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return pred();
}

export interface ExitInfo {
  readonly code: number | null;
  readonly sig: NodeJS.Signals | null;
}

export interface StartedNode<R> {
  readonly child: ChildProcess;
  readonly ready: Promise<R>;
  readonly exited: Promise<ExitInfo>;
}

export function startNode<R>(script: string, parseReady: (payload: string) => R, env: Readonly<Record<string, string>> = {}): StartedNode<R> {
  const child = spawn(process.execPath, [...NODE_ARGS, "--input-type=module", "-e", script], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  let out = "";
  child.stdout?.on("data", (d: Buffer) => (out += d));
  const ready = new Promise<R>((resolve, reject) => {
    let seen = false;
    child.stdout?.on("data", () => {
      if (seen) return;
      const line = out.split("\n").find((l) => l.startsWith("READY "));
      if (!line) return;
      seen = true;
      try {
        resolve(parseReady(line.slice("READY ".length)));
      } catch (err) {
        reject(err);
      }
    });
    child.on("error", (err) => {
      if (!seen) reject(err);
    });
    child.on("exit", (code, sig) => {
      if (!seen) reject(new Error(`child exited (code ${code}, signal ${sig}) before READY; stdout: ${out}`));
    });
  });
  ready.catch(() => {});
  const exited = new Promise<ExitInfo>((resolve) => child.on("exit", (code, sig) => resolve({ code, sig })));
  return { child, ready, exited };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
