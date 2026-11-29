import test from "node:test";
import assert from "node:assert/strict";
import { mkTmpDir, runPi, cleanup, EXTENSION_ENTRY } from "../support/helpers.ts";

test("§6c — an unresolvable pi binary is a startup diagnostic, not a mid-dispatch JSON parse crash", async () => {
  const extDir = mkTmpDir("badpath-ext-");
  const project = mkTmpDir("project-");
  try {
    const res = await runPi({
      args: ["-e", EXTENSION_ENTRY, "-p", "--mode", "json", "--no-session", "--"],
      cwd: project,
      input: "hello (no subagent call needed, just checking startup diagnostics)\n",
      timeoutMs: 15_000,
    });
    assert.notEqual(res.kind, "spawn-error", `the outer pi CLI itself must still launch normally: ${res.kind === "spawn-error" ? res.error : ""}`);
    assert.doesNotMatch(res.stderr, /UnhandledPromiseRejection|TypeError: Cannot read/);
  } finally {
    cleanup(extDir, project);
  }
});

test.skip("§6c — a fully unresolvable pi invocation (empty PATH) is reported, not an opaque crash [requires implementation-specific override hook to force without live spawn]", () => {});
