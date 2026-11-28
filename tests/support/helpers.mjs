import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT, mkTmpDir } from "./paths.mjs";
import { hasCredentials } from "./live.mjs";

export { REPO_ROOT, mkTmpDir, hasCredentials };
export { EXTENSION_ENTRY } from "./src.mjs";

export function mkFakeHome() {
  const home = mkTmpDir("subagent-home-");
  mkdirSync(path.join(home, ".pi", "agent", "agents"), { recursive: true });
  mkdirSync(path.join(home, ".pi", "agent", "extensions"), { recursive: true });
  return home;
}

export function writeGlobalSubagentConfig(home, configObj) {
  writeFileSync(
    path.join(home, ".pi", "agent", "extensions", "subagent.json"),
    JSON.stringify(configObj, null, 2),
  );
}

export function writeAgent(homeOrProjectAgentsDir, name, { frontmatter = {}, body = "", toolConfigs = {}, localSkills = {} } = {}) {
  const dir = path.join(homeOrProjectAgentsDir, name);
  mkdirSync(dir, { recursive: true });
  const fm = Object.entries(frontmatter)
    .map(([k, v]) => `${k}: ${Array.isArray(v) ? `[${v.join(", ")}]` : JSON.stringify(v)}`)
    .join("\n");
  writeFileSync(path.join(dir, "AGENT.md"), `---\n${fm}\n---\n${body}\n`);
  if (Object.keys(toolConfigs).length) {
    const toolsDir = path.join(dir, "tools");
    mkdirSync(toolsDir, { recursive: true });
    for (const [toolName, cfg] of Object.entries(toolConfigs)) {
      writeFileSync(path.join(toolsDir, `${toolName}.config.json`), JSON.stringify(cfg, null, 2));
    }
  }
  for (const [skillName, skillBody] of Object.entries(localSkills)) {
    const skillDir = path.join(dir, "skills", skillName);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(path.join(skillDir, "SKILL.md"), skillBody);
  }
  return dir;
}

export function globalAgentsDir(home) {
  return path.join(home, ".pi", "agent", "agents");
}

export function projectAgentsDir(projectRoot) {
  const dir = path.join(projectRoot, ".pi", "agents");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function runPi({
  args = [],
  cwd = REPO_ROOT,
  home = undefined,
  input = undefined,
  timeoutMs = 60_000,
  extraEnv = {},
} = {}) {
  return new Promise((resolve) => {
    const env = {
      ...process.env,
      ...(home ? { HOME: home } : {}),
      ...extraEnv,
    };
    const child = spawn("pi", args, { cwd, env });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }
    }, timeoutMs);

    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: null, signal: null, stdout, stderr, timedOut, spawnError: err });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
    if (input !== undefined) {
      child.stdin.write(input);
    }
    child.stdin.end();
  });
}

export function parseJsonEvents(stdout) {
  return stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    })
    .filter(Boolean);
}

export function runPiRpc({ args = [], cwd = REPO_ROOT, home = undefined, timeoutMs = 30_000, extraEnv = {} } = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, ...(home ? { HOME: home } : {}), ...extraEnv };
    const child = spawn("pi", [...args, "--mode", "rpc"], { cwd, env });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch {}
    }, timeoutMs);

    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr, timedOut, notifications: [], spawnError: err });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const notifications = stdout
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((e) => e && e.type === "extension_ui_request" && e.method === "notify")
        .map((e) => ({ message: e.message, notifyType: e.notifyType }));
      resolve({ code, stdout, stderr, timedOut, notifications });
    });
    child.stdin.end();
  });
}

export function cleanup(...dirs) {
  for (const d of dirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
}

export function writeToolStarts(stdout) {
  return parseJsonEvents(stdout).filter((e) => e.type === "tool_execution_start" && e.toolName === "write");
}

export const STRONGER_WRITE_INSTRUCTION =
  "\n\nIMPORTANT: you MUST call the write tool for every file listed above, one call per file, even if a call is refused. Do not answer with text until you have attempted every write.";

export async function runWithWriteAttempt(t, { run, attempted = (res) => writeToolStarts(res.stdout).length > 0, reset = () => {} }) {
  let res = await run("");
  if (attempted(res)) return res;
  reset();
  res = await run(STRONGER_WRITE_INSTRUCTION);
  if (attempted(res)) return res;
  t.skip("model did not attempt a write after one retry with a stronger instruction");
  return null;
}
