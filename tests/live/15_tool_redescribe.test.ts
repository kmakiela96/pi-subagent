import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { mkTmpDir, runPi, cleanup, hasCredentials } from "../support/helpers.ts";
import { isRecord } from "../support/events.ts";
import { readJsonFile } from "../support/probe-output.ts";

interface RedescribeProbe {
  readonly re: unknown;
  readonly desc: unknown;
}

function parseRedescribeProbe(raw: unknown): RedescribeProbe {
  assert.ok(isRecord(raw), "probe output must be an object");
  return { re: raw["re"], desc: raw["desc"] };
}

test("Appendix F — re-registering a tool at session_start replaces the description the model sees", async (t) => {
  const dir = mkTmpDir("redescribe-");
  try {
    const out = path.join(dir, "out.json");
    const payload = path.join(dir, "payload.json");
    const ext = path.join(dir, "probe.mjs");
    writeFileSync(
      ext,
      `import { writeFileSync } from "node:fs";
export default function (pi) {
  const mk = (d) => ({ name: "probe_tool", label: "p", description: d, parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "x" }] }; } });
  pi.registerTool(mk("ORIGINAL_DESC_AAA"));
  const o = {};
  pi.on("session_start", () => {
    try { pi.registerTool(mk("REBUILT_DESC_ZZZ")); o.re = "ok"; } catch (e) { o.re = "ERR " + e.message; }
    o.desc = pi.getAllTools().find((x) => x.name === "probe_tool")?.description;
    writeFileSync(${JSON.stringify(out)}, JSON.stringify(o));
  });
  pi.on("before_provider_request", (e) => { writeFileSync(${JSON.stringify(payload)}, JSON.stringify(e.payload ?? e)); });
}
`,
    );
    await runPi({
      args: ["-p", "--mode", "json", "--no-session", "-e", ext, "hi"],
      cwd: dir,
      timeoutMs: 60_000,
    });
    if (!existsSync(out) || !existsSync(payload)) {
      if (!hasCredentials()) {
        t.skip("no credentials detected; session cannot start");
        return;
      }
      assert.fail("credentials present but session_start or provider request never happened");
    }
    const o = parseRedescribeProbe(readJsonFile(out));
    assert.equal(o.re, "ok", "registerTool must be callable from session_start");
    assert.equal(o.desc, "REBUILT_DESC_ZZZ", "registry reflects the rebuilt description");
    const p = readFileSync(payload, "utf8");
    assert.ok(p.includes("REBUILT_DESC_ZZZ"), "provider payload carries the rebuilt description");
    assert.ok(!p.includes("ORIGINAL_DESC_AAA"), "provider payload no longer carries the original description");
  } finally {
    cleanup(dir);
  }
});
