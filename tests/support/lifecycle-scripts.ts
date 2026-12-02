import path from "node:path";
import { TESTS_ROOT } from "./paths.ts";
import { BUDGET_OWNER, LIFECYCLE, GUARD, NESTING } from "./src.ts";
import { NODE_ARGS, alive } from "./process.ts";

export const NESTING_FIXTURE = path.join(TESTS_ROOT, "support/nested-context.ts");

export { BUDGET_OWNER, LIFECYCLE, GUARD, NESTING, NODE_ARGS, alive };

export type ParentDeathMode = "SIGINT" | "SIGTERM" | "SIGHUP" | "exception" | "exit";
export type TrackedMode = ParentDeathMode | "none";

export interface TrackedReady {
  readonly pid: number;
  readonly dir: string;
}

function readyRecord(payload: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(payload);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`READY payload is not an object: ${payload}`);
  return Object.fromEntries(Object.entries(parsed));
}

function readyNum(rec: Record<string, unknown>, key: string): number {
  const v = rec[key];
  if (typeof v !== "number") throw new Error(`READY payload: ${key} is not a number`);
  return v;
}

export function parseReady(payload: string): TrackedReady {
  const rec = readyRecord(payload);
  const dir = rec["dir"];
  if (typeof dir !== "string") throw new Error("READY payload: dir is not a string");
  return { pid: readyNum(rec, "pid"), dir };
}

export function parseReadyPid(payload: string): { readonly pid: number } {
  return { pid: readyNum(readyRecord(payload), "pid") };
}

export function parseReadyTracking(payload: string): { readonly child: number; readonly grand: number } {
  const rec = readyRecord(payload);
  return { child: readyNum(rec, "child"), grand: readyNum(rec, "grand") };
}

export function trackedParentScript(mode: TrackedMode): string {
  return `
    import { spawn } from "node:child_process";
    import { mkdtempSync } from "node:fs";
    import os from "node:os";
    import path from "node:path";
    const { trackChild, trackTempDir } = await import(${JSON.stringify(LIFECYCLE)});
    const sleeper = spawn("sleep", ["600"], { detached: true, stdio: "ignore" });
    trackChild(sleeper.pid);
    const dir = mkdtempSync(path.join(os.tmpdir(), "pi-subagent-"));
    trackTempDir(dir);
    console.log("READY " + JSON.stringify({ pid: sleeper.pid, dir }));
    setInterval(() => {}, 1000);
    ${mode === "exception" ? `setTimeout(() => { throw new Error("boom"); }, 200);` : ""}
    ${mode === "exit" ? `setTimeout(() => process.exit(0), 200);` : ""}
  `;
}

export function hostSigintParentScript(): string {
  return `
    process.on("SIGINT", () => { console.log("HOST"); setTimeout(() => process.exit(7), 50); });
    ${trackedParentScript("none")}
  `;
}

export function idleGuardChildScript(): string {
  return `
    const mod = await import(${JSON.stringify(GUARD)});
    mod.default();
    setInterval(() => {}, 1000);
  `;
}

export function guardSpawningParentScript(dir: string): string {
  return `
    import { spawn } from "node:child_process";
    const c = spawn(process.execPath, ${JSON.stringify([...NODE_ARGS, "--input-type=module", "-e"])}.concat([${JSON.stringify(idleGuardChildScript())}]), {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, PI_SUBAGENT_PARENT_PID: String(process.pid), PI_SUBAGENT_TEMP_DIR: ${JSON.stringify(dir)} },
    });
    console.log("READY " + JSON.stringify({ pid: c.pid }));
    setInterval(() => {}, 1000);
  `;
}

export const OWN_GROUP_GRANDCHILD = `trap '' TERM; set -m; sleep 600 & echo $!; set +m; while true; do sleep 1; done`;
export const ORPHAN_GRANDCHILD = `trap '' TERM; ( set -m; trap '' TERM; sleep 600 & echo $! ); while true; do sleep 1; done`;
export const LINGERING_ORPHAN = `trap '' TERM; ( set -m; trap '' TERM; sleep 600 & echo $!; sleep 1 ); while true; do sleep 1; done`;
export const FAST_DAEMON = `trap '' TERM; set -m; sleep 600 & echo $!`;

export function trackingParentScript(): string {
  return `
		import { spawn } from "node:child_process";
		const { trackChild } = await import(${JSON.stringify(LIFECYCLE)});
		const c = spawn("bash", ["-c", ${JSON.stringify(OWN_GROUP_GRANDCHILD)}], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
		trackChild(c.pid);
		c.stdout.once("data", (d) => console.log("READY " + JSON.stringify({ child: c.pid, grand: Number(String(d).trim()) })));
		setInterval(() => {}, 1000);
	`;
}

export function guardedGrandchildScript(): string {
  return `
		import { spawn } from "node:child_process";
		const guard = (await import(${JSON.stringify(GUARD)})).default;
		guard();
		const c = spawn("bash", ["-c", ${JSON.stringify(OWN_GROUP_GRANDCHILD)}], { stdio: ["ignore", "pipe", "ignore"] });
		c.stdout.once("data", (d) => console.log("GRAND " + String(d).trim() + " " + c.pid));
		setInterval(() => {}, 1000);
	`;
}

export function guardedGrandchildParentScript(): string {
  return `
		import { spawn } from "node:child_process";
		const c = spawn(process.execPath, ${JSON.stringify([...NODE_ARGS, "--input-type=module", "-e"])}.concat([${JSON.stringify(guardedGrandchildScript())}]), {
			detached: true, stdio: ["ignore", "inherit", "inherit"],
			env: { ...process.env, PI_SUBAGENT_PARENT_PID: String(process.pid) },
		});
		console.log("CHILD " + c.pid);
		setInterval(() => {}, 1000);
	`;
}

export function guardedChildScript(): string {
  return `
		const guard = (await import(${JSON.stringify(GUARD)})).default;
		guard();
		const { spawn } = await import("node:child_process");
		const c = spawn("bash", ["-c", ${JSON.stringify(FAST_DAEMON)}], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
		c.stdout.once("data", (d) => console.log("GRAND " + String(d).trim() + " " + c.pid));
		process.on("SIGTERM", () => {});
		setInterval(() => {}, 1000);
	`;
}
