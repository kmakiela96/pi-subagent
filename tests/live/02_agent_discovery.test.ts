import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { writeFileSync, mkdirSync } from "node:fs";
import {
  mkFakeHome,
  globalAgentsDir,
  runPiRpc,
  assertExited,
  cleanup,
  EXTENSION_ENTRY,
} from "../support/helpers.ts";
import { materializeAgent, agentDefinition, writeRawAgentMd } from "../support/agents.ts";
import type { Notification } from "../support/events.ts";

function notifyText(notifications: readonly Notification[]): string {
  return notifications.map((n) => n.message).join("\n");
}

test("directory name is the agent's identity; a differing frontmatter name is ignored + diagnosed", async () => {
  const home = mkFakeHome();
  try {
    agentDefinition(globalAgentsDir(home), "qa-engineer", {
      description: "QA agent",
      extraFrontmatter: { name: "totally-different-name" },
      body: "You are a QA agent.",
    });
    const res = await runPiRpc({
      args: ["-e", EXTENSION_ENTRY],
      home,
      timeoutMs: 30_000,
    });
    assertExited(res);
    assert.equal(res.timedOut, false);
    assert.equal(res.code, 0);
    const text = notifyText(res.notifications);

    assert.match(text, /qa-engineer/);
    assert.match(text, /totally-different-name|name.*(mismatch|ignored|differ)/i);
  } finally {
    cleanup(home);
  }
});

test("agent directory with no AGENT.md does not crash discovery and is reported", async () => {
  const home = mkFakeHome();
  try {
    mkdirSync(path.join(globalAgentsDir(home), "broken-agent"), { recursive: true });
    agentDefinition(globalAgentsDir(home), "good-agent", {
      description: "A working agent",
      body: "ok",
    });
    const res = await runPiRpc({
      args: ["-e", EXTENSION_ENTRY],
      home,
      timeoutMs: 30_000,
    });
    assertExited(res);

    assert.equal(res.timedOut, false);
    assert.equal(res.code, 0);
    assert.match(notifyText(res.notifications), /broken-agent/);
  } finally {
    cleanup(home);
  }
});

test("AGENT.md with wrong case (Agent.md) is not discovered and is reported", async () => {
  const home = mkFakeHome();
  try {
    const dir = path.join(globalAgentsDir(home), "wrong-case");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "Agent.md"), "---\ndescription: x\n---\nbody");
    const res = await runPiRpc({
      args: ["-e", EXTENSION_ENTRY],
      home,
      timeoutMs: 30_000,
    });
    assertExited(res);
    assert.equal(res.timedOut, false);
    assert.equal(res.code, 0);
    assert.match(notifyText(res.notifications), /wrong-case/);
  } finally {
    cleanup(home);
  }
});

test("AGENT.md missing required 'description' is reported as a diagnostic, not a crash", async () => {
  const home = mkFakeHome();
  try {
    materializeAgent(globalAgentsDir(home), "no-desc", { frontmatter: "", body: "hi" });
    const res = await runPiRpc({
      args: ["-e", EXTENSION_ENTRY],
      home,
      timeoutMs: 30_000,
    });
    assertExited(res);
    assert.equal(res.timedOut, false);
    assert.equal(res.code, 0);
    assert.match(notifyText(res.notifications), /no-desc/);
  } finally {
    cleanup(home);
  }
});

test("unparseable YAML frontmatter is reported, other agents still load", async () => {
  const home = mkFakeHome();
  try {
    writeRawAgentMd(globalAgentsDir(home), "bad-yaml", "---\ndescription: [unterminated\n---\nbody");
    agentDefinition(globalAgentsDir(home), "fine-agent", { description: "ok", body: "ok" });
    const res = await runPiRpc({
      args: ["-e", EXTENSION_ENTRY],
      home,
      timeoutMs: 30_000,
    });
    assertExited(res);
    assert.equal(res.timedOut, false);
    assert.equal(res.code, 0);
    const text = notifyText(res.notifications);
    assert.match(text, /bad-yaml/);

    assert.doesNotMatch(text, /fine-agent/);
  } finally {
    cleanup(home);
  }
});

test("tools/<x>.config.json for a tool not listed in tools: is flagged as a diagnostic", async () => {
  const home = mkFakeHome();
  try {
    agentDefinition(globalAgentsDir(home), "orphan-config", {
      description: "agent",
      tools: ["read"],
      body: "hi",
      toolConfigs: { write: { blockedPaths: ["src/**"] } },
    });
    const res = await runPiRpc({
      args: ["-e", EXTENSION_ENTRY],
      home,
      timeoutMs: 30_000,
    });
    assertExited(res);
    assert.equal(res.timedOut, false);
    assert.equal(res.code, 0);
    const text = notifyText(res.notifications);
    assert.match(text, /orphan-config/);
    assert.match(text, /write/);
  } finally {
    cleanup(home);
  }
});

test("both comma-separated-string and list spellings are accepted for tools/skills/extensions", async () => {
  const home = mkFakeHome();
  try {
    writeRawAgentMd(globalAgentsDir(home), "csv-agent", "---\ndescription: csv style\ntools: read, grep\n---\nbody");
    agentDefinition(globalAgentsDir(home), "list-agent", {
      description: "list style",
      tools: ["read", "grep"],
      body: "body",
    });
    const res = await runPiRpc({
      args: ["-e", EXTENSION_ENTRY],
      home,
      timeoutMs: 30_000,
    });
    assertExited(res);
    assert.equal(res.timedOut, false);
    assert.equal(res.code, 0);

    const text = notifyText(res.notifications);
    assert.doesNotMatch(text, /csv-agent/);
    assert.doesNotMatch(text, /list-agent/);
  } finally {
    cleanup(home);
  }
});

test("agent's declared model, if stale/unknown, produces a session_start discovery diagnostic", async () => {
  const home = mkFakeHome();
  try {
    agentDefinition(globalAgentsDir(home), "stale-model-agent", {
      description: "agent",
      model: "totally-not-a-real-model-xyz",
      body: "hi",
    });
    const res = await runPiRpc({
      args: ["-e", EXTENSION_ENTRY],
      home,
      timeoutMs: 30_000,
    });
    assertExited(res);
    assert.equal(res.timedOut, false);
    assert.equal(res.code, 0);
    const text = notifyText(res.notifications);
    assert.match(text, /stale-model-agent/);
    assert.match(text, /totally-not-a-real-model-xyz|model/i);
  } finally {
    cleanup(home);
  }
});
