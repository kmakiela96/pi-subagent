import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTmpDir, runPi, cleanup, hasCredentials, REPO_ROOT } from "../support/helpers.mjs";
import { liveTest } from "../support/live.mjs";
import { RUNTIME } from "../support/src.mjs";

const CAPTURE = path.join(REPO_ROOT, "tests", "fixtures", "p3_capture_ext.mjs");
const PLACEHOLDER = "__pi_deferred_placeholder__";
const SCRUB = { PI_SUBAGENT_PARENT_PID: undefined, PI_SUBAGENT_TEMP_DIR: undefined, PI_SUBAGENT_TAG: undefined, PI_SUBAGENT_DIR: undefined };

function mkAgent(cwd, withCli) {
  const bin = path.join(cwd, "fixture-bin");
  fs.writeFileSync(bin, "#!/bin/true\n");
  fs.chmodSync(bin, 0o755);
  const dir = path.join(cwd, "agent");
  fs.mkdirSync(path.join(dir, "tools"), { recursive: true });
  fs.writeFileSync(path.join(dir, "AGENT.md"), `---\nname: a\ndescription: d\ntools: ${withCli ? "fixturecli" : "read"}\n---\nb\n`);
  fs.writeFileSync(
    path.join(dir, "tools", "fixturecli.cli.json"),
    JSON.stringify({ binary: bin, description: "CLIDESC_MARKER", subcommands: { "issue view": { positionals: { min: 1, max: 1 } } } }),
  );
  return dir;
}

async function run(cwd, tools, withCli) {
  const out = path.join(cwd, "out.json");
  const dir = mkAgent(cwd, withCli);
  if (!withCli) fs.rmSync(path.join(dir, "tools", "fixturecli.cli.json"));
  const args = ["-p", "--no-session", "--no-extensions", "--no-builtin-tools", "--tools", tools, "-e", withCli ? RUNTIME : CAPTURE, ...(withCli ? ["-e", CAPTURE] : []), "hi"];
  const res = await runPi({ args, cwd, timeoutMs: 90_000, extraEnv: { ...SCRUB, ...(withCli ? { PI_SUBAGENT_DIR: dir } : {}), P3_OUT: out } });
  if (!fs.existsSync(out)) {
    if (!hasCredentials()) return undefined;
    assert.fail(`no provider request captured: ${res.stdout}${res.stderr}`);
  }
  return JSON.parse(fs.readFileSync(out, "utf8"));
}

const toolNames = (p) => (p.tools ?? []).map((x) => x.name ?? x.function?.name ?? x.function_declarations?.[0]?.name);
const sysText = (p) => {
  const s = p.system ?? p.instructions ?? p.messages?.find((m) => m.role === "system" || m.role === "developer")?.content;
  return typeof s === "string" ? s : Array.isArray(s) ? s.map((b) => (typeof b === "string" ? b : b?.text ?? "")).join("\n") : JSON.stringify(s ?? "");
};

liveTest("live: child runtime with a CLI config registers it; tool is owned by the runtime, active and advertised; absent in a sibling run without it", async (t) => {
  const cwd = mkTmpDir("p3cli-");
  const cwd2 = mkTmpDir("p3cli-sib-");
  try {
    const o = await run(cwd, "fixturecli", true);
    if (!o) return t.skip("no credentials detected; no provider request was made");
    assert.ok(o.active.includes("fixturecli"), JSON.stringify(o.active));
    const mine = o.all.find((x) => x.name === "fixturecli");
    assert.ok(mine);
    assert.equal(fs.realpathSync(mine.path), fs.realpathSync(RUNTIME));
    const names = toolNames(o.payload);
    assert.ok(names.includes("fixturecli"), JSON.stringify(names));
    for (const n of names) assert.ok(n === "fixturecli" || n === PLACEHOLDER, `unexpected tool ${n}`);
    const entry = o.payload.tools.find((x) => JSON.stringify(x).includes("fixturecli"));
    assert.match(JSON.stringify(entry), /CLIDESC_MARKER/);
    assert.match(JSON.stringify(entry), /"maxItems":\d+/);
    const sys = sysText(o.payload);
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
    fs.writeFileSync(path.join(dir, "tools", "fixturecli.cli.json"), JSON.stringify({ binary: "/nonexistent/x", subcommands: { a: {} } }));
    const res = await runPi({
      args: ["-p", "--mode", "json", "--no-session", "--no-extensions", "--no-builtin-tools", "--tools", "fixturecli", "-e", RUNTIME, "hi"],
      cwd,
      timeoutMs: 90_000,
      extraEnv: { ...SCRUB, PI_SUBAGENT_DIR: dir },
    });
    assert.equal(res.code, 1);
    assert.match(res.stdout + res.stderr, /fixturecli\.cli\.json/);
    assert.ok(!res.stdout.includes('"message_start"'));
  } finally {
    cleanup(cwd);
  }
});
