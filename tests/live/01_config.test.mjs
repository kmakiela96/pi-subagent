import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkFakeHome, writeGlobalSubagentConfig, runPiRpc, cleanup, EXTENSION_ENTRY } from "../support/helpers.mjs";

function notifyText(notifications) {
  return notifications.map((n) => n.message).join("\n");
}

test("missing config file is normal and yields built-in defaults (no error)", async () => {
  const home = mkFakeHome();
  try {
    const { code, notifications, timedOut } = await runPiRpc({
      args: ["-e", EXTENSION_ENTRY],
      home,
      timeoutMs: 30_000,
    });
    assert.equal(timedOut, false);
    assert.equal(code, 0);

    assert.doesNotMatch(notifyText(notifications), /invalid config|failed to load/i);
  } finally {
    cleanup(home);
  }
});

test("existing but invalid config (unrecognized key) is a hard error, not silently ignored", async () => {
  const home = mkFakeHome();
  try {
    writeGlobalSubagentConfig(home, {
      timeouts: { idleMs: 1000 },
      totallyUnknownKey: true,
    });
    const { code, notifications, timedOut } = await runPiRpc({
      args: ["-e", EXTENSION_ENTRY],
      home,
      timeoutMs: 30_000,
    });
    assert.equal(timedOut, false);

    assert.match(
      notifyText(notifications),
      /subagent\.json|invalid configuration|totallyUnknownKey|additional propert/i,
      `expected an invalid-config diagnostic; got notifications: ${JSON.stringify(notifications)}`,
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
    });
    const { code, notifications, timedOut } = await runPiRpc({
      args: ["-e", EXTENSION_ENTRY],
      home,
      timeoutMs: 30_000,
    });
    assert.equal(timedOut, false);
    assert.equal(code, 0);
    assert.doesNotMatch(
      notifyText(notifications),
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
    writeGlobalSubagentConfig(home, { cwdAllowlist: ["/"] });
    const { notifications, timedOut } = await runPiRpc({
      args: ["-e", EXTENSION_ENTRY],
      home,
      timeoutMs: 30_000,
    });
    assert.equal(timedOut, false);
    assert.match(
      notifyText(notifications),
      /cwdAllowlist|filesystem root|containment off/i,
      `expected a rejection diagnostic; got: ${JSON.stringify(notifications)}`,
    );
  } finally {
    cleanup(home);
  }
});

test("cwdAllowlist entry resolving to the user's home directory is rejected", async () => {
  const home = mkFakeHome();
  try {
    writeGlobalSubagentConfig(home, { cwdAllowlist: [home] });
    const { notifications, timedOut } = await runPiRpc({
      args: ["-e", EXTENSION_ENTRY],
      home,
      timeoutMs: 30_000,
    });
    assert.equal(timedOut, false);
    assert.match(
      notifyText(notifications),
      /cwdAllowlist|home directory|containment off/i,
      `expected a rejection diagnostic; got: ${JSON.stringify(notifications)}`,
    );
  } finally {
    cleanup(home);
  }
});

test("cwdAllowlist entry containing a glob segment is rejected", async () => {
  const home = mkFakeHome();
  try {
    writeGlobalSubagentConfig(home, { cwdAllowlist: [path.join(home, "bar", "*")] });
    const { notifications, timedOut } = await runPiRpc({
      args: ["-e", EXTENSION_ENTRY],
      home,
      timeoutMs: 30_000,
    });
    assert.equal(timedOut, false);
    assert.match(
      notifyText(notifications),
      /cwdAllowlist|glob/i,
      `expected a rejection diagnostic; got: ${JSON.stringify(notifications)}`,
    );
  } finally {
    cleanup(home);
  }
});

test("cwdAllowlist entry containing a literal '..' segment is rejected", async () => {
  const home = mkFakeHome();
  try {

    writeGlobalSubagentConfig(home, { cwdAllowlist: [`${home}/foo/../bar`] });
    const { notifications, timedOut } = await runPiRpc({
      args: ["-e", EXTENSION_ENTRY],
      home,
      timeoutMs: 30_000,
    });
    assert.equal(timedOut, false);
    assert.match(
      notifyText(notifications),
      /cwdAllowlist|\.\.|parent-director/i,
      `expected a rejection diagnostic; got: ${JSON.stringify(notifications)}`,
    );
  } finally {
    cleanup(home);
  }
});

test("relative cwdAllowlist entry is rejected (must be absolute)", async () => {
  const home = mkFakeHome();
  try {
    writeGlobalSubagentConfig(home, { cwdAllowlist: ["relative/path"] });
    const { notifications, timedOut } = await runPiRpc({
      args: ["-e", EXTENSION_ENTRY],
      home,
      timeoutMs: 30_000,
    });
    assert.equal(timedOut, false);
    assert.match(
      notifyText(notifications),
      /cwdAllowlist|absolute/i,
      `expected a rejection diagnostic; got: ${JSON.stringify(notifications)}`,
    );
  } finally {
    cleanup(home);
  }
});
