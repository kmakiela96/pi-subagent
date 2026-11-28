import { importSrc, WATCHDOG } from "../support/src.mjs";
const { terminateGroup } = await importSrc(WATCHDOG);
import { spawn } from "node:child_process";

const graceMs = Number(process.argv[2] ?? 500);
const child = spawn("bash", ["-c", "trap '' TERM; sleep 30"], { detached: true, stdio: "ignore" });
child.unref();
const pid = child.pid;

await new Promise((r) => setTimeout(r, 300));

terminateGroup(pid, graceMs);

console.log(JSON.stringify({ pid }));
