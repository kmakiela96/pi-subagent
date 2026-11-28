import * as fs from "node:fs";
import * as path from "node:path";
import { FAKE_PI, mkTmpDir } from "./paths.mjs";
import { importSrc } from "./src.mjs";
import { makeAgentDefinition, makeFakeExtensionApi } from "./unit-harness.mjs";

export const MESSAGE_START = '{"type":"message_start"}\n';

export function messageEnd(text = "done") {
  return `{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":${JSON.stringify(text)}}]}}\n`;
}

export function messageScript({ chunks = [MESSAGE_START, messageEnd()], exitCode = 0, ...extra } = {}) {
  return { chunks, exitCode, delayMsBetweenChunks: 0, ...extra };
}

export function writeJson(file, obj) {
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

export function writeAgentWithConfigs(root, name, { tools = [], description, configs, raw, extensions = [] } = {}) {
  const dir = makeAgentDefinition(root, name, { tools, description, extensions }).dir;
  if (configs || raw) {
    fs.mkdirSync(path.join(dir, "tools"), { recursive: true });
    for (const [n, c] of Object.entries(configs ?? {})) fs.writeFileSync(path.join(dir, "tools", `${n}.config.json`), JSON.stringify(c));
    for (const [n, c] of Object.entries(raw ?? {})) fs.writeFileSync(path.join(dir, "tools", n), c);
  }
  return dir;
}

export function makeDispatchEnv(prefix, { extensionsDir = false, global, log = false, capture, script = messageScript() } = {}) {
  const agentDir = mkTmpDir(`${prefix}-agentdir-`);
  const project = mkTmpDir(`${prefix}-project-`);
  const root = path.join(agentDir, "agents");
  fs.mkdirSync(root, { recursive: true });
  if (extensionsDir || global) fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
  if (global) fs.writeFileSync(path.join(agentDir, "extensions", "subagent.json"), JSON.stringify(global));
  const env = { agentDir, project, root };
  if (log) {
    env.log = path.join(project, "spawn.log");
    fs.writeFileSync(env.log, "");
  }
  if (capture) {
    env.capture = path.join(project, capture);
    fs.writeFileSync(env.capture, "");
  }
  env.script = writeJson(path.join(project, "script.json"), script);
  return env;
}

export function fakePiOverlay({ agentDir, script, log, capture } = {}, extra = {}) {
  const overlay = { PI_SUBAGENT_PI_BIN: FAKE_PI };
  if (agentDir !== undefined) overlay.PI_CODING_AGENT_DIR = agentDir;
  if (script !== undefined) overlay.FAKE_PI_SCRIPT = script;
  if (log !== undefined) overlay.FAKE_PI_LOG = log;
  if (capture !== undefined) overlay.FAKE_PI_CAPTURE = capture;
  return { ...overlay, ...extra };
}

export function applyEnv(overlay) {
  const saved = {};
  for (const [k, v] of Object.entries(overlay)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

export async function withEnv(overlay, fn) {
  const restore = applyEnv(overlay);
  try {
    return await fn();
  } finally {
    restore();
  }
}

export async function loadExtension(api = makeFakeExtensionApi()) {
  const mod = await importSrc("index.ts");
  mod.default(api.pi);
  return api;
}

export async function startSession(state, ctx) {
  for (const h of state.sessionStartHandlers) await h({}, ctx);
}

export function spawnCount(log) {
  return fs.readFileSync(log, "utf-8").split("\n").filter((l) => l.includes(" start ")).length;
}

export function readCaptures(capture) {
  return fs.readFileSync(capture, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

export function extensionArgs(argv) {
  return argv.flatMap((a, i) => (argv[i - 1] === "-e" ? [a] : []));
}
