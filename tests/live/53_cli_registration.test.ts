import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTmpDir, runPi, assertExited, cleanup, hasCredentials, REPO_ROOT } from "../support/helpers.ts";
import { liveTest, SUBAGENT_ENV_SCRUB as SCRUB } from "../support/live.ts";
import { RUNTIME } from "../support/src.ts";
import { agentDefinition, type CliConfigInput } from "../support/agents.ts";
import { writeCliConfig } from "../support/cli-fixtures.ts";
import {
  DEFERRED_PLACEHOLDER as PLACEHOLDER,
  parseCaptureProbeState,
  payloadSystemText,
  payloadToolNames,
  payloadTools,
  readJsonFile,
  type CaptureProbeState,
} from "../support/probe-output.ts";

const CAPTURE = path.join(REPO_ROOT, "tests", "fixtures", "p3_capture_ext.mjs");

function mkAgent(cwd: string, withCli: boolean): string {
  const bin = path.join(cwd, "fixture-bin");
  fs.writeFileSync(bin, "#!/bin/true\n");
  fs.chmodSync(bin, 0o755);
  const fixturecli = { binary: bin, description: "CLIDESC_MARKER", subcommands: { "issue view": { positionals: { min: 1, max: 1 } } } } satisfies CliConfigInput;
  const { dir } = agentDefinition(cwd, "agent", {
    description: "d",
    tools: [withCli ? "fixturecli" : "read"],
    body: "b",
    extraFrontmatter: { name: "a" },
    cliConfigs: withCli ? { fixturecli } : {},
  });
  return dir;
}

async function run(cwd: string, tools: string, withCli: boolean): Promise<CaptureProbeState | undefined> {
  const out = path.join(cwd, "out.json");
  const dir = mkAgent(cwd, withCli);
  const args = ["-p", "--no-session", "--no-extensions", "--no-builtin-tools", "--tools", tools, "-e", withCli ? RUNTIME : CAPTURE, ...(withCli ? ["-e", CAPTURE] : []), "hi"];
  const res = await runPi({ args, cwd, timeoutMs: 90_000, extraEnv: { ...SCRUB, ...(withCli ? { PI_SUBAGENT_DIR: dir } : {}), P3_OUT: out } });
  if (!fs.existsSync(out)) {
    if (!hasCredentials()) return undefined;
    assert.fail(`no provider request captured: ${res.stdout}${res.stderr}`);
  }
  return parseCaptureProbeState(readJsonFile(out));
}

liveTest("live: child runtime with a CLI config registers it; tool is owned by the runtime, active and advertised; absent in a sibling run without it", async (t) => {
  const cwd = mkTmpDir("p3cli-");
  const cwd2 = mkTmpDir("p3cli-sib-");
  try {
    const o = await run(cwd, "fixturecli", true);
    if (!o) return t.skip("no credentials detected; no provider request was made");
    assert.ok(o.active.includes("fixturecli"), JSON.stringify(o.active));
    const mine = o.all.find((x) => x.name === "fixturecli");
    assert.ok(mine);
    assert.ok(mine.path !== undefined, "registry entry must carry a source path");
    assert.equal(fs.realpathSync(mine.path), fs.realpathSync(RUNTIME));
    const names = payloadToolNames(o.payload);
    assert.ok(names.includes("fixturecli"), JSON.stringify(names));
    for (const n of names) assert.ok(n === "fixturecli" || n === PLACEHOLDER, `unexpected tool ${n}`);
    const entry = payloadTools(o.payload).find((x) => JSON.stringify(x).includes("fixturecli"));
    assert.match(JSON.stringify(entry), /CLIDESC_MARKER/);
    assert.match(JSON.stringify(entry), /"maxItems":\d+/);
    const sys = payloadSystemText(o.payload);
    assert.match(sys, /- fixturecli: /);
    assert.match(sys, /^- Use the fixturecli tool, never a shell/m);
    assert.doesNotMatch(sys, /CLIDESC_MARKER/);

    const sib = await run(cwd2, "read", false);
    assert.ok(sib);
    assert.ok(!sib.active.includes("fixturecli"));
    assert.ok(!sib.all.some((x) => x.name === "fixturecli"));
    assert.doesNotMatch(JSON.stringify(sib.payload), /fixturecli|CLIDESC_MARKER/);
  } finally {
    cleanup(cwd, cwd2);
  }
});

liveTest("live: a broken CLI config aborts the child with exit 1 before any model message", async () => {
  const cwd = mkTmpDir("p3cli-bad-");
  try {
    const dir = mkAgent(cwd, true);
    writeCliConfig(dir, "fixturecli", { binary: "/nonexistent/x", subcommands: { a: {} } });
    const res = await runPi({
      args: ["-p", "--mode", "json", "--no-session", "--no-extensions", "--no-builtin-tools", "--tools", "fixturecli", "-e", RUNTIME, "hi"],
      cwd,
      timeoutMs: 90_000,
      extraEnv: { ...SCRUB, PI_SUBAGENT_DIR: dir },
    });
    assertExited(res);
    assert.equal(res.code, 1);
    assert.match(res.stdout + res.stderr, /fixturecli\.cli\.json/);
    assert.ok(!res.stdout.includes('"message_start"'));
  } finally {
    cleanup(cwd);
  }
});
