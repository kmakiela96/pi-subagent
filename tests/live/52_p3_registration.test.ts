import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { realpathSync, existsSync } from "node:fs";
import { mkTmpDir, runPi, assertExited, cleanup, hasCredentials, REPO_ROOT } from "../support/helpers.ts";
import { SUBAGENT_ENV_SCRUB as SCRUB } from "../support/live.ts";
import { at } from "../support/at.ts";
import {
  DEFERRED_PLACEHOLDER as PLACEHOLDER,
  parseCaptureProbeState,
  payloadSystemText,
  payloadToolNames,
  payloadTools,
  readJsonFile,
  type CaptureProbeState,
} from "../support/probe-output.ts";

const PROBE = path.join(REPO_ROOT, "tests", "fixtures", "p3_probe_ext.mjs");
const DUP = path.join(REPO_ROOT, "tests", "fixtures", "p3_dup_ext.mjs");

type ProbeOutcome =
  | { readonly kind: "skip"; readonly reason: string }
  | { readonly kind: "data"; readonly data: CaptureProbeState };

type ExtraEnv = Readonly<Record<string, string>>;

const cache = new Map<string, Promise<ProbeOutcome>>();

function probe(
  t: TestContext,
  toolArgs: readonly string[],
  extraEnv: ExtraEnv = {},
  builtinFlag: readonly string[] = ["--no-builtin-tools"],
): Promise<CaptureProbeState | undefined> {
  const key = JSON.stringify([toolArgs, extraEnv, builtinFlag]);
  let pending = cache.get(key);
  if (pending === undefined) {
    pending = runProbe(toolArgs, extraEnv, builtinFlag);
    cache.set(key, pending);
  }
  return pending.then((r) => {
    if (r.kind === "skip") {
      t.skip(r.reason);
      return undefined;
    }
    return r.data;
  });
}

async function runProbe(toolArgs: readonly string[], extraEnv: ExtraEnv, builtinFlag: readonly string[]): Promise<ProbeOutcome> {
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
        return { kind: "skip", reason: "no credentials detected; no provider request was made" };
      }
      assert.fail("credentials present but the provider request hook never fired");
    }
    return { kind: "data", data: parseCaptureProbeState(readJsonFile(out)) };
  } finally {
    cleanup(dir);
  }
}

function payloadText(payload: CaptureProbeState["payload"]): string {
  return JSON.stringify(payload);
}

test("Appendix H A1/A4 — listed new tool is active and in the payload; placeholder always present", async (t) => {
  const o = await probe(t, ["--tools", "p3probe"]);
  if (!o) return;
  assert.ok(o.active.includes("p3probe"));
  const names = payloadToolNames(o.payload);
  assert.ok(names.includes("p3probe"), JSON.stringify(names));
  assert.ok(names.includes(PLACEHOLDER), JSON.stringify(names));
  for (const n of names) assert.ok(n === "p3probe" || n === PLACEHOLDER, `unexpected tool ${n}`);
});

test("Appendix H A2 — unlisted new tool is absent from active set and payload", async (t) => {
  const o = await probe(t, ["--tools", "read"]);
  if (!o) return;
  assert.ok(!o.active.includes("p3probe"));
  assert.ok(!o.all.some((x) => x.name === "p3probe"));
  assert.ok(!payloadToolNames(o.payload).includes("p3probe"));
  assert.doesNotMatch(payloadText(o.payload), /P3(DESC|SNIPPET|GUIDE)_MARKER/);
});

test("Appendix H A3 — with built-ins disabled and no --tools, the extension tool is ACTIVE", async (t) => {
  const o = await probe(t, []);
  if (!o) return;
  assert.ok(o.active.includes("p3probe"));
  assert.ok(payloadToolNames(o.payload).includes("p3probe"));
});

test("Appendix H B1-B3 — description in tool entry only; snippet and guidelines in system prompt", async (t) => {
  const o = await probe(t, ["--tools", "p3probe"]);
  if (!o) return;
  const entry = payloadTools(o.payload).find((x) => JSON.stringify(x).includes("p3probe"));
  assert.match(JSON.stringify(entry), /P3DESC_MARKER/);
  const sys = payloadSystemText(o.payload);
  assert.doesNotMatch(sys, /P3DESC_MARKER/);
  assert.match(sys, /- p3probe: P3SNIPPET_MARKER snippet text/);
  assert.match(sys, /^- P3GUIDE_MARKER guideline text$/m);
  assert.doesNotMatch(JSON.stringify(entry), /P3(SNIPPET|GUIDE)_MARKER/);
});

test("Appendix H B4 — a registered but inactive tool contributes nothing to the payload", async (t) => {
  const o = await probe(t, ["--tools", "p3probe"], { P3_DEACTIVATE: "1" });
  if (!o) return;
  assert.ok(o.activeAfter, "probe must report the active set after deactivation");
  assert.ok(!o.activeAfter.includes("p3probe"));
  assert.doesNotMatch(payloadText(o.payload), /P3(DESC|SNIPPET|GUIDE)_MARKER|p3probe/);
});

test("Appendix H C1 — registry reports sourceInfo.path equal to the -e load path, tool active", async (t) => {
  const o = await probe(t, ["--tools", "p3probe"]);
  if (!o) return;
  const e = o.all.find((x) => x.name === "p3probe");
  assert.ok(e);
  assert.ok(e.path !== undefined, "registry entry must carry a source path");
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
    assertExited(r);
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
  for (const n of ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"] as const) {
    assert.ok(o.all.some((x) => x.name === n), `built-in ${n} missing`);
  }
  const mine = o.all.filter((x) => x.name === "p3probe");
  assert.equal(mine.length, 1);
  const only = at(mine, 0);
  assert.ok(only.path !== undefined, "registry entry must carry a source path");
  assert.equal(realpathSync(only.path), realpathSync(PROBE));
});
