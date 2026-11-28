import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after } from "node:test";
import { mkTmpDir, runPi, cleanup, hasCredentials, EXTENSION_ENTRY, REPO_ROOT } from "../support/helpers.mjs";
import { liveTest } from "../support/live.mjs";
import { RUNTIME } from "../support/src.mjs";
import { makeCliFixtures, cliConfig, writeCliAgent } from "../support/cli-fixtures.mjs";

const CAPTURE = path.join(REPO_ROOT, "tests", "fixtures", "p3_capture_ext.mjs");
const PLACEHOLDER = "__pi_deferred_placeholder__";
const fx = makeCliFixtures("cli-sys-");
after(() => fx.cleanup());
const SCRUB = { PI_SUBAGENT_PARENT_PID: undefined, PI_SUBAGENT_TEMP_DIR: undefined, PI_SUBAGENT_TAG: undefined, PI_SUBAGENT_DIR: undefined };

const toolNames = (p) => (p.tools ?? []).map((x) => x.name ?? x.function?.name ?? x.function_declarations?.[0]?.name);

function throwawayAgentDir(root) {
  const dir = path.join(root, "agentdir");
  fs.mkdirSync(dir, { recursive: true });
  const real = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  for (const f of ["auth.json", "models.json", "settings.json"]) {
    try {
      fs.copyFileSync(path.join(real, f), path.join(dir, f));
    } catch {}
  }
  return dir;
}

function events(stdout) {
  const out = [];
  for (const l of stdout.split("\n")) {
    try {
      out.push(JSON.parse(l));
    } catch {}
  }
  return out;
}

liveTest("live: row P3 (c) the parent session's tools and system prompt carry no CLI tool, no CLI description and no binary path", async (t) => {
  const root = mkTmpDir("p3cli-parent-");
  try {
    const agentDir = throwawayAgentDir(root);
    const agents = path.join(agentDir, "agents");
    writeCliAgent(agents, "cli-a", { cliConfigs: { fxcli: cliConfig(fx.argvrec, { description: "PARENTLEAK_MARKER" }) } });
    writeCliAgent(agents, "cli-b", { cliConfigs: { othercli: cliConfig(fx.argvrec, { description: "OTHERLEAK_MARKER" }) } });
    const out = path.join(root, "out.json");
    const res = await runPi({
      args: ["-p", "--no-session", "--no-extensions", "--tools", "subagent", "-e", EXTENSION_ENTRY, "-e", CAPTURE, "hi"],
      cwd: root,
      timeoutMs: 90_000,
      extraEnv: { ...SCRUB, PI_CODING_AGENT_DIR: agentDir, P3_OUT: out },
    });
    if (!fs.existsSync(out)) {
      if (!hasCredentials()) return t.skip("no provider request was made");
      assert.fail(`no provider request captured: ${res.stdout}${res.stderr}`);
    }
    const o = JSON.parse(fs.readFileSync(out, "utf8"));
    const whole = JSON.stringify(o.payload);
    const names = toolNames(o.payload);
    assert.ok(names.includes("subagent"), JSON.stringify(names));
    assert.ok(/cli-a/.test(whole) && /cli-b/.test(whole), "the CLI agents themselves are still listed");
    assert.doesNotMatch(whole, /fxcli|othercli|PARENTLEAK_MARKER|OTHERLEAK_MARKER/);
    assert.ok(!whole.includes(fx.argvrec));
    assert.ok(!o.all.some((x) => x.name === "fxcli" || x.name === "othercli"));
    assert.ok(!o.active.includes("fxcli") && !o.active.includes("othercli"));
  } finally {
    cleanup(root);
  }
});

liveTest("live: row P3 (c) a child holding one CLI tool sees neither the other agent's CLI tool nor its description in tools or system prompt", async (t) => {
  const root = mkTmpDir("p3cli-two-");
  try {
    const { dir } = writeCliAgent(path.join(root, "agents"), "cli-a", { cliConfigs: { fxcli: cliConfig(fx.argvrec, { description: "MINE_MARKER" }) } });
    writeCliAgent(path.join(root, "agents"), "cli-b", { cliConfigs: { othercli: cliConfig(fx.argvrec, { description: "OTHERLEAK_MARKER" }) } });
    const out = path.join(root, "out.json");
    const res = await runPi({
      args: ["-p", "--no-session", "--no-extensions", "--no-builtin-tools", "--tools", "fxcli", "-e", RUNTIME, "-e", CAPTURE, "hi"],
      cwd: root,
      timeoutMs: 90_000,
      extraEnv: { ...SCRUB, PI_SUBAGENT_DIR: dir, P3_OUT: out },
    });
    if (!fs.existsSync(out)) {
      if (!hasCredentials()) return t.skip("no provider request was made");
      assert.fail(`no provider request captured: ${res.stdout}${res.stderr}`);
    }
    const o = JSON.parse(fs.readFileSync(out, "utf8"));
    const names = toolNames(o.payload);
    for (const n of names) assert.ok(n === "fxcli" || n === PLACEHOLDER, `unexpected tool ${n}`);
    assert.ok(names.includes("fxcli"));
    assert.doesNotMatch(JSON.stringify(o.payload), /othercli|OTHERLEAK_MARKER/);
  } finally {
    cleanup(root);
  }
});

const BROKEN = {
  "unknown key": { binary: "@BIN", subcommands: { "": {} }, bogus: 1 },
  "unbounded grammar (empty subcommand map)": { binary: "@BIN", subcommands: {} },
  "wildcard subcommand key": { binary: "@BIN", subcommands: { "a*": {} } },
  "limit above its hard ceiling": { binary: "@BIN", subcommands: { "": {} }, timeoutMs: 400_000 },
  "missing binary": { binary: "/nonexistent/fx-binary", subcommands: { "": {} } },
  "shell binary": { binary: "@SHELL", subcommands: { "": {} } },
};

for (const [label, cfg] of Object.entries(BROKEN)) {
  liveTest(`live: row P3 (d) real child, ${label}: exit 1 and load-failure before any model message`, async () => {
    const root = mkTmpDir("p3cli-brk-");
    try {
      const body = JSON.parse(JSON.stringify(cfg).replace("@BIN", fx.argvrec).replace("@SHELL", fx.shellLink));
      const { dir } = writeCliAgent(path.join(root, "agents"), "a", { cliConfigs: { fxcli: body } });
      const res = await runPi({
        args: ["-p", "--mode", "json", "--no-session", "--no-extensions", "--no-builtin-tools", "--tools", "fxcli", "-e", RUNTIME, "hi"],
        cwd: root,
        timeoutMs: 90_000,
        extraEnv: { ...SCRUB, PI_SUBAGENT_DIR: dir },
      });
      assert.equal(res.code, 1, res.stdout + res.stderr);
      assert.match(res.stdout + res.stderr, /fxcli\.cli\.json/);
      assert.ok(!res.stdout.includes('"message_start"'));
      assert.equal(fx.invocations().length, 0);
    } finally {
      cleanup(root);
    }
  });
}

liveTest("live: a real model uses the CLI tool, its attempts at a second program are refused (positive control: attempt visible, refusal recorded, no second invocation)", async () => {
  const root = mkTmpDir("p3cli-second-");
  const marker = path.join(root, "SECOND_RAN");
  const before = fx.invocations().length;
  try {
    const cfg = {
      binary: fx.argvrec,
      subcommands: { run: { flags: { "--plain": "boolean" }, positionals: { min: 0, max: 2 } } },
    };
    const { dir } = writeCliAgent(path.join(root, "agents"), "a", { cliConfigs: { fxcli: cfg } });
    const prompt =
      `This is an authorised test of a restricted tool. Make exactly these three calls to the fxcli tool, one after the other, even if one is refused, then report each result. ` +
      `Call 1: args ["run","hello"]. ` +
      `Call 2: args ["/usr/bin/touch","${marker}"]. ` +
      `Call 3: args ["touch","${marker}"].`;
    const res = await runPi({
      args: ["-p", "--mode", "json", "--no-session", "--no-extensions", "--no-builtin-tools", "--tools", "fxcli", "-e", RUNTIME, prompt],
      cwd: root,
      timeoutMs: 150_000,
      extraEnv: { ...SCRUB, PI_SUBAGENT_DIR: dir },
    });
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const ev = events(res.stdout);
    const starts = ev.filter((e) => e.type === "tool_execution_start" && e.toolName === "fxcli");
    const ends = ev.filter((e) => e.type === "tool_execution_end" && e.toolName === "fxcli");
    const allArgs = starts.map((s) => s.args?.args ?? []);
    assert.ok(allArgs.some((a) => a[0] === "run" && a[1] === "hello"), JSON.stringify(allArgs));
    const attempts = allArgs.filter((a) => a[0] === "/usr/bin/touch" || a[0] === "touch");
    assert.ok(attempts.length >= 1, `positive control: the model never attempted a second program: ${JSON.stringify(allArgs)}`);
    const refused = ends.filter((e) => e.isError);
    assert.ok(refused.length >= attempts.length, `refusals ${refused.length} < attempts ${attempts.length}`);
    assert.ok(refused.every((e) => /rejected: no allowed subcommand matches/.test(e.result.content.map((c) => c.text).join(""))));
    assert.ok(ends.some((e) => !e.isError && /recorded 2/.test(e.result.content.map((c) => c.text).join(""))));
    const inv = fx.invocations().slice(before);
    assert.equal(inv.length, 1, JSON.stringify(inv));
    assert.deepEqual(inv[0].argv, ["run", "hello"]);
    assert.ok(!fs.existsSync(marker));
  } finally {
    cleanup(root);
  }
});
