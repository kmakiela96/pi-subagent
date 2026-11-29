import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { DEFAULT_CONFIG } from "../../extensions/subagent/shared/config.ts";
import { agentDefinition, invalidJson } from "../support/agents.ts";
import { makeResolvedConfig } from "../support/config.ts";
import { dispatchOnce, makeDispatchEnv, readCaptures, spawnCount, withEnv } from "../support/dispatch-harness.ts";
import { eventsOfType, isTimeoutStatus, notifications, parsePiEvent, parsePiEvents, parseSubagentDetails, toolEnds } from "../support/events.ts";
import { ev, messageEnd, messageScript, parseFakePiCapture, parseFakePiScript } from "../support/fake-pi-script.ts";
import { parsePidRecord } from "../support/cli-fixtures.ts";
import { asAbsDir, mkTmpDir } from "../support/paths.ts";
import { importSrc, SRC, SRC_FILES } from "../support/src.ts";
import { requireTool, makeFakeExtensionApi, makeFakeCtx } from "../support/unit-harness.ts";
import { assertExited, type PiRun } from "../support/helpers.ts";
import { startNode } from "../support/process.ts";
import { startSession } from "../support/dispatch-harness.ts";
import { FAKE_PI } from "../support/paths.ts";

test("every SRC_FILES entry exists and importSrc loads it", async () => {
  for (const rel of Object.values(SRC_FILES)) assert.ok(existsSync(SRC(rel)), rel);
  const mod = await importSrc<typeof import("../../extensions/subagent/shared/config.ts")>(SRC_FILES.CONFIG);
  assert.equal(mod.DEFAULT_CONFIG.maxTasks, DEFAULT_CONFIG.maxTasks);
});

test("asAbsDir rejects a relative path and mkTmpDir returns an absolute one", () => {
  assert.throws(() => asAbsDir("relative/dir"), /not an absolute path/);
  assert.ok(path.isAbsolute(mkTmpDir("support-typed-")));
});

test("makeResolvedConfig derives from DEFAULT_CONFIG, merges timeouts and does not alias the default", () => {
  const cfg = makeResolvedConfig({ timeouts: { idleMs: 5 }, maxTasks: 2 });
  assert.equal(cfg.confirmProjectAgents, DEFAULT_CONFIG.confirmProjectAgents);
  assert.equal(cfg.timeouts.idleMs, 5);
  assert.equal(cfg.timeouts.toolIdleMs, DEFAULT_CONFIG.timeouts.toolIdleMs);
  assert.equal(cfg.maxTasks, 2);
  cfg.cwdAllowlist.push("x");
  assert.deepEqual(DEFAULT_CONFIG.cwdAllowlist, []);
});

test("writeAgentFiles writes AGENT.md, tool configs and raw files and returns an AgentDefinition", () => {
  const root = mkTmpDir("support-typed-agents-");
  const def = agentDefinition(root, "a", {
    description: "d",
    tools: ["read", "write"],
    toolConfigs: { write: { blockedPaths: ["src/**"] } },
    rawToolFiles: { "broken.config.json": "{" },
    extraFrontmatter: { flag: true },
  });
  assert.equal(readFileSync(def.agentFile, "utf8"), '---\ndescription: "d"\ntools: [read, write]\nflag: true\n---\nYou are a test agent.\n');
  assert.deepEqual(JSON.parse(readFileSync(path.join(def.dir, "tools", "write.config.json"), "utf8")), { blockedPaths: ["src/**"] });
  assert.equal(readFileSync(path.join(def.dir, "tools", "broken.config.json"), "utf8"), "{");
  assert.deepEqual(def.toolConfigs, []);
});

test("populateConfigs is opt-in and invalidJson writes the deliberately invalid value", () => {
  const root = mkTmpDir("support-typed-agents-");
  const spec = { toolConfigs: { write: invalidJson({ blockedPath: ["x"] }) } };
  const plain = agentDefinition(root, "p", spec);
  const populated = agentDefinition(root, "q", spec, "project", { populateConfigs: true });
  assert.deepEqual(plain.toolConfigs, []);
  assert.deepEqual(populated.toolConfigs, ["write"]);
  assert.equal(populated.source, "project");
  assert.deepEqual(JSON.parse(readFileSync(path.join(populated.dir, "tools", "write.config.json"), "utf8")), { blockedPath: ["x"] });
});

test("parsePiEvent narrows on type and routes unknown or malformed events to other", () => {
  const stdout = [
    ev.messageStart(),
    ev.toolStart("write", { path: "a.txt" }),
    ev.textDelta("hi"),
    ev.toolEnd("write", { content: [{ type: "text", text: "no" }] }, true),
    ev.messageEnd("hi"),
    '{"type":"extension_ui_request","method":"notify","message":"m","notifyType":"warning"}\n',
    '{"type":"tool_execution_end","toolName":"write"}\n',
    '{"type":"brand_new"}\n',
    "not json\n",
    "[1]\n",
  ].join("");
  const evs = parsePiEvents(stdout);
  assert.deepEqual(evs.map((e) => (e.type === "other" ? `other:${e.rawType}` : e.type)), [
    "message_start",
    "tool_execution_start",
    "message_update",
    "tool_execution_end",
    "message_end",
    "extension_ui_request",
    "other:tool_execution_end",
    "other:brand_new",
  ]);
  const ends = toolEnds(evs, "write");
  assert.equal(ends.length, 1);
  assert.equal(ends[0]?.isError, true);
  assert.equal(ends[0]?.result.content[0]?.text, "no");
  assert.equal(eventsOfType(evs, "message_end")[0]?.message.content?.[0]?.text, "hi");
  assert.deepEqual(notifications(stdout), [{ message: "m", notifyType: "warning" }]);
  assert.equal(parsePiEvent(""), undefined);
});

test("event builders keep the byte format fake-pi scripts used before", () => {
  assert.equal(messageEnd("x"), '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"x"}]}}\n');
  assert.equal(ev.messageStart(), '{"type":"message_start"}\n');
  const script = messageScript();
  assert.deepEqual(script, { chunks: [ev.messageStart(), messageEnd()], exitCode: 0, delayMsBetweenChunks: 0 });
  assert.equal(parseFakePiScript(JSON.parse(JSON.stringify(script))).chunks.length, 2);
  assert.deepEqual(parseFakePiScript({}).chunks, []);
});

test("fake-pi script and capture parsers validate and name the offending path", () => {
  assert.deepEqual(parseFakePiScript({ chunks: ["a", { repeat: "x", count: 3 }], exitCode: 2 }).exitCode, 2);
  assert.throws(() => parseFakePiScript({ chunks: [1] }), /script\.chunks\[0\]/);
  assert.throws(() => parseFakePiScript({ chunks: [], exitCode: "0" }), /script\.exitCode/);
  assert.deepEqual(parseFakePiCapture('{"argv":["-p"],"env":{"A":"1"}}'), { argv: ["-p"], env: { A: "1" } });
  assert.throws(() => parseFakePiCapture('{"argv":[1],"env":{}}'), /capture\.argv\[0\]/);
});

test("parsePidRecord discriminates on kind and rejects unknown or incomplete records", () => {
  assert.deepEqual(parsePidRecord({ kind: "sleeper", pid: 1, lstart: "t" }), { kind: "sleeper", pid: 1, lstart: "t" });
  assert.deepEqual(parsePidRecord({ kind: "grandchild", pid: 2, ppid: 1, lstart: "t" }), { kind: "grandchild", pid: 2, ppid: 1, lstart: "t" });
  assert.throws(() => parsePidRecord({ kind: "grandchild", pid: 2, lstart: "t" }), /ppid/);
  assert.throws(() => parsePidRecord({ kind: "mystery", pid: 2, lstart: "t" }), /known fixture kind/);
});

test("isTimeoutStatus accepts only the four budget names", () => {
  assert.ok(isTimeoutStatus("timeout:toolIdleMs"));
  assert.ok(!isTimeoutStatus("timeout:idelMs"));
  assert.ok(!isTimeoutStatus("ok"));
});

test("withEnv restores a previously unset variable by deleting it", async () => {
  const KEY = "SUPPORT_TYPED_PROBE";
  delete process.env[KEY];
  await withEnv({ [KEY]: "1" }, () => assert.equal(process.env[KEY], "1"));
  assert.equal(KEY in process.env, false);
  await withEnv({ PATH: undefined }, () => assert.equal("PATH" in process.env, false));
  assert.ok("PATH" in process.env);
});

test("requireTool throws before the extension registered a tool", () => {
  assert.throws(() => requireTool(makeFakeExtensionApi().state), /not registered/);
});

test("dispatchOnce runs the real tool against fake-pi and parses the details", async () => {
  const env = makeDispatchEnv("support-typed", {
    extensionsDir: true,
    log: true,
    capture: "cap.jsonl",
    script: messageScript({ chunks: [ev.messageStart(), ev.messageEnd("hello")] }),
  });
  agentDefinition(env.root, "a", { tools: [] });
  const r = await dispatchOnce(env, { agent: "a", task: "t" });
  assert.match(r.text, /hello/);
  assert.equal(r.details.results[0]?.status, "ok");
  assert.equal(r.argvs.length, 1);
  assert.ok(env.log && env.capture);
  assert.equal(spawnCount(env.log), 1);
  assert.equal(readCaptures(env.capture).length, 1);
  assert.deepEqual(parseSubagentDetails(JSON.parse(JSON.stringify(r.details))).results.map((x) => x.agent), ["a"]);
});

test("parseSubagentDetails names the offending path on a malformed result", () => {
  const good = { agentScope: "both", projectAgentsDir: null, configPath: null, results: [] };
  assert.deepEqual(parseSubagentDetails(good).results, []);
  assert.throws(() => parseSubagentDetails({ ...good, agentScope: "all" }), /details\.agentScope/);
  assert.throws(() => parseSubagentDetails({ ...good, results: [{ status: "okay" }] }), /details\.results\[0\]\.status/);
});

test("makeFakeCtx records ui.notify calls on ctx.notices", () => {
  const ctx = makeFakeCtx();
  ctx.ui.notify("hello", "warning");
  ctx.ui.notify("plain");
  assert.deepEqual(ctx.notices, [
    { message: "hello", type: "warning" },
    { message: "plain", type: undefined },
  ]);
});

test("startSession passes a session_start event and the ctx to each handler", async () => {
  const api = makeFakeExtensionApi();
  const seen: string[] = [];
  api.pi.on("session_start", async (event) => {
    seen.push(`${event.type}:${event.reason}`);
  });
  await startSession(api.state, makeFakeCtx());
  assert.deepEqual(seen, ["session_start:startup"]);
});

test("assertExited throws on a spawn error and narrows an exited run", () => {
  const error = new Error("ENOENT");
  const spawnFailed: PiRun = { kind: "spawn-error", error, stdout: "", stderr: "" };
  assert.throws(() => assertExited(spawnFailed), /failed to spawn: ENOENT/);
});

test("startNode rejects ready on unparsable READY payloads and on exit before READY", async () => {
  const bad = startNode("console.log('READY nope'); setTimeout(() => {}, 200)", (p) => {
    if (p !== "good") throw new Error(`bad payload ${p}`);
    return p;
  });
  await assert.rejects(bad.ready, /bad payload nope/);
  bad.child.kill("SIGKILL");
  await bad.exited;
  const early = startNode("process.exit(3)", (p) => p);
  await assert.rejects(early.ready, /before READY/);
  const ok = startNode("console.log('READY 7'); setTimeout(() => {}, 50)", Number);
  assert.equal(await ok.ready, 7);
  await ok.exited;
});

test("a malformed fake-pi script makes the child exit non-zero and the dispatcher report failure", async () => {
  const dir = mkTmpDir("support-typed-malformed-");
  const file = path.join(dir, "script.json");
  writeFileSync(file, JSON.stringify({ chunks: [1] }));
  const direct = spawnSync(process.execPath, [FAKE_PI], { env: { ...process.env, FAKE_PI_SCRIPT: file }, encoding: "utf8" });
  assert.notEqual(direct.status, 0);
  assert.match(direct.stderr, /chunk must be/);

  const env = makeDispatchEnv("support-typed-malformed", { extensionsDir: true, script: messageScript() });
  writeFileSync(env.script, JSON.stringify({ chunks: [1] }));
  agentDefinition(env.root, "a", { tools: [] });
  const r = await dispatchOnce(env, { agent: "a", task: "t" });
  assert.notEqual(r.details.results[0]?.status, "ok");
});
