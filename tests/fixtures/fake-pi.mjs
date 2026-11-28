#!/usr/bin/env node

import { readFileSync, appendFileSync } from "node:fs";
import { spawn } from "node:child_process";

if (process.argv.includes("--version")) {
  console.log("0.85.1 (fake-pi test double)");
  process.exit(0);
}

const scriptPath = process.env.FAKE_PI_SCRIPT;
if (!scriptPath) {
  console.error("fake-pi: FAKE_PI_SCRIPT env var not set");
  process.exit(1);
}
const script = JSON.parse(readFileSync(scriptPath, "utf-8"));

process.stdin.resume();
process.stdin.on("data", () => {});

function logTiming(phase) {
  if (!process.env.FAKE_PI_LOG) return;
  try {
    appendFileSync(process.env.FAKE_PI_LOG, `${process.pid} ${phase} ${Date.now()}\n`);
  } catch {

  }
}

async function main() {
  if (process.env.FAKE_PI_CAPTURE) {
    appendFileSync(process.env.FAKE_PI_CAPTURE, JSON.stringify({ argv: process.argv.slice(2), env: process.env }) + "\n");
  }
  logTiming("start");
  if (script.hangMs) {
    await new Promise((r) => setTimeout(r, script.hangMs));
  }
  const delay = script.delayMsBetweenChunks ?? 20;
  for (const chunk of script.chunks ?? []) {

    const data = typeof chunk === "string" ? Buffer.from(chunk, "latin1") : Buffer.from((chunk.prefix ?? "") + (chunk.repeat ?? "x").repeat(chunk.count ?? 0) + (chunk.suffix ?? ""), "utf8");
    if (!process.stdout.write(data)) await new Promise((r) => process.stdout.once("drain", r));
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
  }
  if (script.leakPipeMs) {
    const g = spawn(process.execPath, ["-e", `setTimeout(()=>{},${script.leakPipeMs})`], {
      detached: true,
      stdio: ["ignore", "inherit", "inherit"],
    });
    if (process.env.FAKE_PI_LEAK_PID_FILE) appendFileSync(process.env.FAKE_PI_LEAK_PID_FILE, `${g.pid}\n`);
    g.unref();
  }
  logTiming("end");
  const code = script.exitCode ?? 0;
  process.stdout.write("", () => process.exit(code));
}

main();
