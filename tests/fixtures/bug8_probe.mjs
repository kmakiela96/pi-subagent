// @ts-check
import { importSrc, WATCHDOG } from "../support/src.ts";
import { spawn } from "node:child_process";

/** @type {typeof import("../../extensions/subagent/process/watchdog.ts")} */
const { terminateGroup } = await importSrc(WATCHDOG);

const graceMs = Number(process.argv[2] ?? 500);
const child = spawn("bash", ["-c", "trap '' TERM; sleep 30"], { detached: true, stdio: "ignore" });
child.unref();
const pid = child.pid;

await new Promise((r) => setTimeout(r, 300));

if (pid === undefined) throw new Error("bug8_probe: spawn gave no pid");
terminateGroup(pid, graceMs);

console.log(JSON.stringify({ pid }));
