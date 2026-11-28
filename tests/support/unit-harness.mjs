import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT, FAKE_PI, mkTmpDir } from "./paths.mjs";

export { REPO_ROOT, FAKE_PI, mkTmpDir };

export function fakeInvocation() {
  return {
    command: process.execPath,
    prefixArgs: [FAKE_PI],
    description: `${process.execPath} ${FAKE_PI} (fake test double)`,
  };
}

export function fakePiScriptEnv(scriptObj, { logFile } = {}) {
  const dir = mkTmpDir("fake-pi-script-");
  const file = path.join(dir, "script.json");
  writeFileSync(file, JSON.stringify(scriptObj));
  const env = { FAKE_PI_SCRIPT: file };
  if (logFile) env.FAKE_PI_LOG = logFile;
  return env;
}

export function makeAgentDefinition(root, name, { description = "test agent", tools = [], skills = [], extensions = [], contextFiles = false, body = "You are a test agent.", model } = {}) {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  const fm = [
    `description: ${JSON.stringify(description)}`,
    tools.length ? `tools: [${tools.join(", ")}]` : null,
    skills.length ? `skills: [${skills.join(", ")}]` : null,
    extensions.length ? `extensions: [${extensions.join(", ")}]` : null,
    contextFiles ? "contextFiles: true" : null,
    model ? `model: ${JSON.stringify(model)}` : null,
  ]
    .filter(Boolean)
    .join("\n");
  const agentFile = path.join(dir, "AGENT.md");
  writeFileSync(agentFile, `---\n${fm}\n---\n${body}\n`);
  return {
    name,
    description,
    model,
    tools,
    skills,
    extensions,
    contextFiles,
    source: "user",
    dir,
    agentFile,
    toolConfigs: [],
    cliConfigs: [],
  };
}

export function makeResolvedConfig(overrides = {}) {
  return {
    timeouts: {
      idleMs: 180_000,
      toolIdleMs: 600_000,
      toolAbsoluteMs: 1_800_000,
      batchAbsoluteMs: 7_200_000,
      ...(overrides.timeouts ?? {}),
    },
    outputCapBytes: 51_200,
    retainedBytesPerTask: 8_388_608,
    maxConcurrency: 4,
    maxTasks: 8,
    cwdAllowlist: [],
    knownExtensionTools: {},
    ...overrides,
  };
}

export function makeFakeExtensionApi() {
  const state = { tool: null, tools: {}, commands: {}, sessionStartHandlers: [] };
  const pi = {
    on(event, handler) {
      if (event === "session_start") state.sessionStartHandlers.push(handler);
    },
    registerTool(def) {
      state.tools[def.name] = def;
      if (def.name === "subagent") state.tool = def;
    },
    registerCommand(name, opts) {
      state.commands[name] = opts;
    },
    getAllTools: () => [],
  };
  return { pi, state };
}

export function makeFakeCtx({ cwd, model, isProjectTrusted = true, hasUI = false } = {}) {
  return {
    cwd,
    model,
    modelRegistry: { getAvailable: () => [] },
    isProjectTrusted: () => isProjectTrusted,
    hasUI,
    ui: {
      notify: () => {},
      confirm: async () => true,
    },
  };
}
