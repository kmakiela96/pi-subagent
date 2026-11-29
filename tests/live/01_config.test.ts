import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkFakeHome, writeGlobalSubagentConfig, runPiRpc, assertExited, cleanup, EXTENSION_ENTRY } from "../support/helpers.ts";
import { invalidJson } from "../support/agents.ts";
import type { SubagentJson } from "../support/config.ts";
import type { Notification } from "../support/events.ts";

function notifyText(notifications: readonly Notification[]): string {
  return notifications.map((n) => n.message).join("\n");
}

test("missing config file is normal and yields built-in defaults (no error)", async () => {
  const home = mkFakeHome();
  try {
    const res = await runPiRpc({
      args: ["-e", EXTENSION_ENTRY],
      home,
      timeoutMs: 30_000,
    });
    assertExited(res);
    assert.equal(res.timedOut, false);
    assert.equal(res.code, 0);

    assert.doesNotMatch(notifyText(res.notifications), /invalid config|failed to load/i);
  } finally {
    cleanup(home);
  }
});

test("existing but invalid config (unrecognized key) is a hard error, not silently ignored", async () => {
  const home = mkFakeHome();
  try {
    writeGlobalSubagentConfig(
      home,
      invalidJson({
        timeouts: { idleMs: 1000 },
        totallyUnknownKey: true,
      }),
    );
    const res = await runPiRpc({
      args: ["-e", EXTENSION_ENTRY],
      home,
      timeoutMs: 30_000,
    });
    assertExited(res);
    assert.equal(res.timedOut, false);

    assert.match(
      notifyText(res.notifications),
      /subagent\.json|invalid configuration|totallyUnknownKey|additional propert/i,
      `expected an invalid-config diagnostic; got notifications: ${JSON.stringify(res.notifications)}`,
    );
  } finally {
    cleanup(home);
  }
});

test("documented example config (including knownExtensionTools) is accepted as-is in P0", async () => {
  const home = mkFakeHome();
  try {
    writeGlobalSubagentConfig(home, {
      timeouts: {
        idleMs: 180000,
        toolIdleMs: 600000,
        toolAbsoluteMs: 1800000,
        batchAbsoluteMs: 7200000,
      },
      outputCapBytes: 51200,
      retainedBytesPerTask: 8388608,
      maxConcurrency: 4,
      maxTasks: 8,
      cwdAllowlist: [],
      knownExtensionTools: {
        "ck-pi-extension": ["ck_semantic", "ck_hybrid", "ck_index"],
        "pi-fff": ["grep", "find"],
      },
      agents: {
        "qa-engineer": { timeouts: { toolAbsoluteMs: 300000 } },
      },
    } satisfies SubagentJson);
    const res = await runPiRpc({
      args: ["-e", EXTENSION_ENTRY],
      home,
      timeoutMs: 30_000,
    });
    assertExited(res);
    assert.equal(res.timedOut, false);
    assert.equal(res.code, 0);
    assert.doesNotMatch(
      notifyText(res.notifications),
      /invalid config|failed to load/i,
      "documented example must not fail validation",
    );
  } finally {
    cleanup(home);
  }
});

test("cwdAllowlist entry resolving to filesystem root is rejected as a hard config error", async () => {
  const home = mkFakeHome();
  try {
    writeGlobalSubagentConfig(home, { cwdAllowlist: ["/"] } satisfies SubagentJson);
    const res = await runPiRpc({
      args: ["-e", EXTENSION_ENTRY],
      home,
      timeoutMs: 30_000,
    });
    assertExited(res);
    assert.equal(res.timedOut, false);
    assert.match(
      notifyText(res.notifications),
      /cwdAllowlist|filesystem root|containment off/i,
      `expected a rejection diagnostic; got: ${JSON.stringify(res.notifications)}`,
    );
  } finally {
    cleanup(home);
  }
});

test("cwdAllowlist entry resolving to the user's home directory is rejected", async () => {
  const home = mkFakeHome();
  try {
    writeGlobalSubagentConfig(home, { cwdAllowlist: [home] } satisfies SubagentJson);
    const res = await runPiRpc({
      args: ["-e", EXTENSION_ENTRY],
      home,
      timeoutMs: 30_000,
    });
    assertExited(res);
    assert.equal(res.timedOut, false);
    assert.match(
      notifyText(res.notifications),
      /cwdAllowlist|home directory|containment off/i,
      `expected a rejection diagnostic; got: ${JSON.stringify(res.notifications)}`,
    );
  } finally {
    cleanup(home);
  }
});

test("cwdAllowlist entry containing a glob segment is rejected", async () => {
  const home = mkFakeHome();
  try {
    writeGlobalSubagentConfig(home, { cwdAllowlist: [path.join(home, "bar", "*")] } satisfies SubagentJson);
    const res = await runPiRpc({
      args: ["-e", EXTENSION_ENTRY],
      home,
      timeoutMs: 30_000,
    });
    assertExited(res);
    assert.equal(res.timedOut, false);
    assert.match(
      notifyText(res.notifications),
      /cwdAllowlist|glob/i,
      `expected a rejection diagnostic; got: ${JSON.stringify(res.notifications)}`,
    );
  } finally {
    cleanup(home);
  }
});

test("cwdAllowlist entry containing a literal '..' segment is rejected", async () => {
  const home = mkFakeHome();
  try {
    writeGlobalSubagentConfig(home, { cwdAllowlist: [`${home}/foo/../bar`] } satisfies SubagentJson);
    const res = await runPiRpc({
      args: ["-e", EXTENSION_ENTRY],
      home,
      timeoutMs: 30_000,
    });
    assertExited(res);
    assert.equal(res.timedOut, false);
    assert.match(
      notifyText(res.notifications),
      /cwdAllowlist|\.\.|parent-director/i,
      `expected a rejection diagnostic; got: ${JSON.stringify(res.notifications)}`,
    );
  } finally {
    cleanup(home);
  }
});

test("relative cwdAllowlist entry is rejected (must be absolute)", async () => {
  const home = mkFakeHome();
  try {
    writeGlobalSubagentConfig(home, { cwdAllowlist: ["relative/path"] } satisfies SubagentJson);
    const res = await runPiRpc({
      args: ["-e", EXTENSION_ENTRY],
      home,
      timeoutMs: 30_000,
    });
    assertExited(res);
    assert.equal(res.timedOut, false);
    assert.match(
      notifyText(res.notifications),
      /cwdAllowlist|absolute/i,
      `expected a rejection diagnostic; got: ${JSON.stringify(res.notifications)}`,
    );
  } finally {
    cleanup(home);
  }
});
