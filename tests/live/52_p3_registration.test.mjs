import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync, existsSync, realpathSync } from "node:fs";
import { mkTmpDir, runPi, cleanup, hasCredentials, REPO_ROOT } from "../support/helpers.mjs";

const PROBE = path.join(REPO_ROOT, "tests", "fixtures", "p3_probe_ext.mjs");
const DUP = path.join(REPO_ROOT, "tests", "fixtures", "p3_dup_ext.mjs");
const PLACEHOLDER = "__pi_deferred_placeholder__";
const SCRUB = { PI_SUBAGENT_PARENT_PID: undefined, PI_SUBAGENT_TEMP_DIR: undefined, PI_SUBAGENT_TAG: undefined, PI_SUBAGENT_DIR: undefined };

const cache = new Map();

function probe(t, toolArgs, extraEnv = {}, builtinFlag = ["--no-builtin-tools"]) {
  const key = JSON.stringify([toolArgs, extraEnv, builtinFlag]);
  if (!cache.has(key)) cache.set(key, runProbe(toolArgs, extraEnv, builtinFlag));
  return cache.get(key).then((r) => {
    if (r.skip) {
      t.skip(r.skip);
      return undefined;
    }
    return r.data;
  });
}

async function runProbe(toolArgs, extraEnv, builtinFlag) {
  const dir = mkTmpDir("p3reg-");
  const out = path.join(dir, "out.json");
  try {
    await runPi({
      args: ["-p", "--no-session", "--no-extensions", ...builtinFlag, ...toolArgs, "-e", PROBE, "hi"],
      cwd: dir,
      timeoutMs: 60_000,
      extraEnv: { ...SCRUB, P3_OUT: out, ...extraEnv },
    });
    if (!existsSync(out)) {
      if (!hasCredentials()) {
        return { skip: "no credentials detected; no provider request was made" };
      }
      assert.fail("credentials present but the provider request hook never fired");
    }
    return { data: JSON.parse(readFileSync(out, "utf8")) };
  } finally {
    cleanup(dir);
  }
}

function toolEntries(payload) {
  const tools = payload.tools ?? [];
  return tools.map((x) => x.name ?? x.function?.name ?? x.function_declarations?.[0]?.name);
}

function payloadText(payload) {
  return JSON.stringify(payload);
}

function systemText(payload) {
  const s = payload.system ?? payload.instructions ?? payload.messages?.find((m) => m.role === "system" || m.role === "developer")?.content;
  if (typeof s === "string") return s;
  if (Array.isArray(s)) return s.map((b) => (typeof b === "string" ? b : b?.text ?? "")).join("\n");
  return JSON.stringify(s ?? "");
}

test("Appendix H A1/A4 — listed new tool is active and in the payload; placeholder always present", async (t) => {
  const o = await probe(t, ["--tools", "p3probe"]);
  if (!o) return;
  assert.ok(o.active.includes("p3probe"));
  const names = toolEntries(o.payload);
  assert.ok(names.includes("p3probe"), JSON.stringify(names));
  assert.ok(names.includes(PLACEHOLDER), JSON.stringify(names));
  for (const n of names) assert.ok(n === "p3probe" || n === PLACEHOLDER, `unexpected tool ${n}`);
});

test("Appendix H A2 — unlisted new tool is absent from active set and payload", async (t) => {
  const o = await probe(t, ["--tools", "read"]);
  if (!o) return;
  assert.ok(!o.active.includes("p3probe"));
  assert.ok(!o.all.some((x) => x.name === "p3probe"));
  assert.ok(!toolEntries(o.payload).includes("p3probe"));
  assert.doesNotMatch(payloadText(o.payload), /P3(DESC|SNIPPET|GUIDE)_MARKER/);
});

test("Appendix H A3 — with built-ins disabled and no --tools, the extension tool is ACTIVE", async (t) => {
  const o = await probe(t, []);
  if (!o) return;
  assert.ok(o.active.includes("p3probe"));
  assert.ok(toolEntries(o.payload).includes("p3probe"));
});

test("Appendix H B1-B3 — description in tool entry only; snippet and guidelines in system prompt", async (t) => {
  const o = await probe(t, ["--tools", "p3probe"]);
  if (!o) return;
  const entry = o.payload.tools.find((x) => JSON.stringify(x).includes("p3probe"));
  assert.match(JSON.stringify(entry), /P3DESC_MARKER/);
  const sys = systemText(o.payload);
  assert.doesNotMatch(sys, /P3DESC_MARKER/);
  assert.match(sys, /- p3probe: P3SNIPPET_MARKER snippet text/);
  assert.match(sys, /^- P3GUIDE_MARKER guideline text$/m);
  assert.doesNotMatch(JSON.stringify(entry), /P3(SNIPPET|GUIDE)_MARKER/);
});

test("Appendix H B4 — a registered but inactive tool contributes nothing to the payload", async (t) => {
  const o = await probe(t, ["--tools", "p3probe"], { P3_DEACTIVATE: "1" });
  if (!o) return;
  assert.ok(!o.activeAfter.includes("p3probe"));
  assert.doesNotMatch(payloadText(o.payload), /P3(DESC|SNIPPET|GUIDE)_MARKER|p3probe/);
});

test("Appendix H C1 — registry reports sourceInfo.path equal to the -e load path, tool active", async (t) => {
  const o = await probe(t, ["--tools", "p3probe"]);
  if (!o) return;
  const e = o.all.find((x) => x.name === "p3probe");
  assert.ok(e);
  assert.equal(realpathSync(e.path), realpathSync(PROBE));
  assert.equal(e.source, "cli");
  assert.equal(e.scope, "temporary");
  assert.ok(o.active.includes("p3probe"));
});

test("Appendix H C2 — a second extension registering the same name makes pi exit 1 with a conflict", async () => {
  const dir = mkTmpDir("p3dup-");
  try {
    const r = await runPi({
      args: ["-p", "--no-session", "--no-extensions", "--no-builtin-tools", "--tools", "p3probe", "-e", PROBE, "-e", DUP, "hi"],
      cwd: dir,
      timeoutMs: 60_000,
      extraEnv: { ...SCRUB, P3_OUT: path.join(dir, "out.json") },
    });
    assert.equal(r.code, 1, r.stdout + r.stderr);
    const msg = r.stdout + r.stderr;
    assert.match(msg, /conflicts with/i);
    assert.match(msg, /p3probe/);
    assert.ok(msg.includes(PROBE) || msg.includes(realpathSync(PROBE)), msg);
  } finally {
    cleanup(dir);
  }
});

test("Appendix H C3 — the new name collides with no built-in", async (t) => {
  const o = await probe(t, [], {}, []);
  if (!o) return;
  for (const n of ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]) {
    assert.ok(o.all.some((x) => x.name === n), `built-in ${n} missing`);
  }
  const mine = o.all.filter((x) => x.name === "p3probe");
  assert.equal(mine.length, 1);
  assert.equal(realpathSync(mine[0].path), realpathSync(PROBE));
});
