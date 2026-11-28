import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { mkTmpDir, runPi, cleanup, hasCredentials } from "../support/helpers.mjs";

const BUILTINS = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"];

test("Appendix E — getAllTools throws at load, enumerates built-ins and extension tools from session_start", async (t) => {
  const dir = mkTmpDir("registry-");
  try {
    const out = path.join(dir, "out.json");
    const ext = path.join(dir, "probe.mjs");
    writeFileSync(
      ext,
      `import { writeFileSync } from "node:fs";
export default function (pi) {
  pi.registerTool({ name: "probe_tool", label: "p", description: "d", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "x" }] }; } });
  const snap = () => { try { return pi.getAllTools().map((x) => x.name); } catch (e) { return "ERR " + e.message; } };
  const o = { load: snap() };
  pi.on("session_start", () => { o.start = snap(); writeFileSync(${JSON.stringify(out)}, JSON.stringify(o)); });
}
`,
    );
    await runPi({
      args: ["-p", "--mode", "json", "--no-session", "-e", ext, "hi"],
      cwd: dir,
      timeoutMs: 60_000,
    });
    if (!existsSync(out)) {
      if (!hasCredentials()) {
        t.skip("no credentials detected; session cannot start");
        return;
      }
      assert.fail("credentials present but session_start never fired");
    }
    const o = JSON.parse(readFileSync(out, "utf8"));
    assert.equal(typeof o.load, "string", "getAllTools must still be unavailable during extension load");
    assert.match(o.load, /not initialized/i);
    assert.ok(Array.isArray(o.start), "getAllTools must work from session_start");
    for (const b of BUILTINS) assert.ok(o.start.includes(b), `built-in ${b} enumerated`);
    assert.ok(o.start.includes("probe_tool"), "extension-registered tool enumerated");
  } finally {
    cleanup(dir);
  }
});
