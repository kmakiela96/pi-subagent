import { writeFileSync } from "node:fs";
import path from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { REPO_ROOT, FAKE_PI, mkTmpDir, type AbsDir } from "./paths.ts";
import { makeResolvedConfig } from "./config.ts";
import { FAKE_PI_ENV, type FakePiScript } from "./fake-pi-script.ts";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionHandler,
  ExtensionToolContext,
  SessionStartEvent,
  PiInvocation,
  SubagentParams,
  ToolDefinition,
} from "./types.ts";
import type { SubagentDetails } from "../../extensions/subagent/host/render.ts";
import type { SubagentParams as SubagentParamsSchema } from "../../extensions/subagent/host/schema.ts";

export { REPO_ROOT, FAKE_PI, mkTmpDir, makeResolvedConfig };

export function fakeInvocation(): PiInvocation {
  return {
    command: process.execPath,
    prefixArgs: [FAKE_PI],
    description: `${process.execPath} ${FAKE_PI} (fake test double)`,
  };
}

export function fakePiScriptEnv(scriptObj: FakePiScript, { logFile }: { readonly logFile?: string } = {}): Record<string, string> {
  const dir = mkTmpDir("fake-pi-script-");
  const file = path.join(dir, "script.json");
  writeFileSync(file, JSON.stringify(scriptObj));
  const env: Record<string, string> = { [FAKE_PI_ENV.SCRIPT]: file };
  if (logFile) env[FAKE_PI_ENV.LOG] = logFile;
  return env;
}

export const USED_API_KEYS = ["on", "registerTool", "registerCommand", "getAllTools"] as const;
type UsedApiKey = (typeof USED_API_KEYS)[number];
export type UsedApi = Pick<ExtensionAPI, UsedApiKey>;
export type FakePi = Omit<UsedApi, "on"> & { on: (event: string, handler: SessionStartHandler) => () => void };

export type RegisteredTool = Omit<ToolDefinition, "renderCall" | "renderResult">;
export type SubagentTool = ToolDefinition<typeof SubagentParamsSchema, SubagentDetails>;
export type CommandOptions = Parameters<ExtensionAPI["registerCommand"]>[1];
export type SessionStartHandler = ExtensionHandler<SessionStartEvent>;

export interface FakeExtensionApi {
  readonly pi: FakePi;
  readonly state: {
    tool: RegisteredTool | null;
    readonly tools: Record<string, RegisteredTool>;
    readonly commands: Record<string, CommandOptions>;
    readonly sessionStartHandlers: SessionStartHandler[];
  };
}

export function makeFakeExtensionApi(): FakeExtensionApi {
  const state: FakeExtensionApi["state"] = { tool: null, tools: {}, commands: {}, sessionStartHandlers: [] };
  const on = (event: string, handler: SessionStartHandler): (() => void) => {
    if (event === "session_start") state.sessionStartHandlers.push(handler);
    return () => {};
  };
  const pi = {
    registerTool(def: RegisteredTool): void {
      state.tools[def.name] = def;
      if (def.name === "subagent") state.tool = def;
    },
    registerCommand(name: string, opts: CommandOptions): void {
      state.commands[name] = opts;
    },
    getAllTools: () => [],
  } satisfies Omit<UsedApi, "on">;
  return { pi: { ...pi, on }, state };
}

export function asExtensionApi(fake: FakePi): ExtensionAPI {
  return fake as ExtensionAPI;
}

function asSubagentTool(def: RegisteredTool): SubagentTool {
  return def as SubagentTool;
}

export function requireTool(state: FakeExtensionApi["state"]): SubagentTool {
  const tool = state.tool;
  if (tool === null) throw new Error("the subagent tool was not registered");
  if (tool.name !== "subagent") throw new Error(`registered tool is "${tool.name}", not subagent`);
  return asSubagentTool(tool);
}

export interface FakeModelRef {
  readonly provider: string;
  readonly id: string;
}

export function fakeModel(ref: FakeModelRef): Model<"openai-completions"> {
  return {
    id: ref.id,
    name: ref.id,
    api: "openai-completions",
    provider: ref.provider,
    baseUrl: "http://localhost:0",
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 1,
    maxTokens: 1,
  };
}

export interface FakeCtxOptions {
  readonly cwd?: AbsDir | string;
  readonly model?: FakeModelRef;
  readonly models?: readonly FakeModelRef[] | (() => readonly FakeModelRef[]);
  readonly isProjectTrusted?: boolean;
  readonly hasUI?: boolean;
  readonly confirm?: (message: string) => Promise<boolean>;
}

export interface FakeNotice {
  readonly message: string;
  readonly type: string | undefined;
}

export interface FakeCtxCore {
  cwd: ExtensionContext["cwd"];
  model: ExtensionContext["model"];
  modelRegistry: Pick<ExtensionContext["modelRegistry"], "getAvailable">;
  isProjectTrusted: ExtensionContext["isProjectTrusted"];
  hasUI: ExtensionContext["hasUI"];
  ui: Pick<ExtensionContext["ui"], "notify" | "confirm">;
}

export interface FakeCtx extends FakeCtxCore {
  readonly notices: FakeNotice[];
}

export function makeFakeCtx({ cwd, model, models = [], isProjectTrusted = true, hasUI = false, confirm }: FakeCtxOptions = {}): FakeCtx {
  const notices: FakeNotice[] = [];
  return {
    cwd: cwd ?? process.cwd(),
    model: model ? fakeModel(model) : undefined,
    modelRegistry: { getAvailable: () => (typeof models === "function" ? models() : models).map(fakeModel) },
    isProjectTrusted: () => isProjectTrusted,
    hasUI,
    ui: {
      notify: (message, type) => {
        notices.push({ message, type });
      },
      confirm: async (_title, message) => (confirm ? confirm(message) : true),
    },
    notices,
  };
}

export function asExtensionContext(fake: FakeCtxCore): ExtensionContext {
  return fake as ExtensionContext;
}

export function asToolContext(fake: FakeCtxCore): ExtensionToolContext {
  return fake as ExtensionToolContext;
}

export function asCommandContext(fake: FakeCtxCore): ExtensionCommandContext {
  return fake as ExtensionCommandContext;
}

export type { SubagentParams, SubagentDetails };
