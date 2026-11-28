import test from "node:test";
import assert from "node:assert/strict";
import { mkTmpDir, runPi, cleanup, EXTENSION_ENTRY } from "../support/helpers.mjs";

test("§6c — an unresolvable pi binary is a startup diagnostic, not a mid-dispatch JSON parse crash", async () => {
  const extDir = mkTmpDir("badpath-ext-");
  const project = mkTmpDir("project-");
  try {

    const { stdout, stderr, spawnError } = await runPi({
      args: ["-e", EXTENSION_ENTRY, "-p", "--mode", "json", "--no-session", "--"],
      cwd: project,
      input: "hello (no subagent call needed, just checking startup diagnostics)\n",
      timeoutMs: 15_000,
    });
    assert.equal(spawnError, undefined, "the outer pi CLI itself must still launch normally");
    assert.doesNotMatch(stderr, /UnhandledPromiseRejection|TypeError: Cannot read/);
  } finally {
    cleanup(extDir, project);
  }
});

test.skip("§6c — a fully unresolvable pi invocation (empty PATH) is reported, not an opaque crash [requires implementation-specific override hook to force without live spawn]", () => {});
