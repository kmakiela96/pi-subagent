import * as fs from "node:fs";
import * as path from "node:path";
import { FAKE_PI, mkTmpDir, type AbsDir } from "./paths.ts";
import { importSrc, SRC_FILES } from "./src.ts";
import {
  asExtensionApi,
  asToolContext,
  asExtensionContext,
  makeFakeCtx,
  makeFakeExtensionApi,
  requireTool,
  type FakeCtx,
  type FakeCtxCore,
  type FakeCtxOptions,
  type FakeExtensionApi,
  type FakeNotice,
  type SubagentTool,
} from "./unit-harness.ts";
import { FAKE_PI_ENV, MESSAGE_START, messageEnd, messageScript, parseFakePiCapture, type FakePiCapture, type FakePiEnvKey, type FakePiScript } from "./fake-pi-script.ts";
import { parseSubagentDetails } from "./events.ts";
import type { SubagentJson } from "./config.ts";
import type { AgentToolResult, SessionStartEvent, SubagentDetails, SubagentParams } from "./types.ts";

export { MESSAGE_START, messageEnd, messageScript };

declare const LogBrand: unique symbol;
declare const CaptureBrand: unique symbol;
export type LogPath = string & { readonly [LogBrand]: true };
export type CapturePath = string & { readonly [CaptureBrand]: true };

export interface DispatchEnv {
  readonly agentDir: AbsDir;
  readonly project: AbsDir;
  readonly root: string;
  readonly script: string;
  readonly log?: LogPath;
  readonly capture?: CapturePath;
}

export interface DispatchEnvOptions {
  readonly extensionsDir?: boolean;
  readonly global?: SubagentJson;
  readonly log?: boolean;
  readonly capture?: string;
  readonly script?: FakePiScript;
}

export function writeJson(file: string, obj: object): string {
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

export function makeDispatchEnv(prefix: string, { extensionsDir = false, global, log = false, capture, script = messageScript() }: DispatchEnvOptions = {}): DispatchEnv {
  const agentDir = mkTmpDir(`${prefix}-agentdir-`);
  const project = mkTmpDir(`${prefix}-project-`);
  const root = path.join(agentDir, "agents");
  fs.mkdirSync(root, { recursive: true });
  if (extensionsDir || global) fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
  if (global) fs.writeFileSync(path.join(agentDir, "extensions", "subagent.json"), JSON.stringify(global));
  let logPath: LogPath | undefined;
  if (log) {
    logPath = path.join(project, "spawn.log") as LogPath;
    fs.writeFileSync(logPath, "");
  }
  let capturePath: CapturePath | undefined;
  if (capture) {
    capturePath = path.join(project, capture) as CapturePath;
    fs.writeFileSync(capturePath, "");
  }
  const scriptPath = writeJson(path.join(project, "script.json"), script);
  return {
    agentDir,
    project,
    root,
    script: scriptPath,
    ...(logPath ? { log: logPath } : {}),
    ...(capturePath ? { capture: capturePath } : {}),
  };
}

export type FakePiOverlayKey = FakePiEnvKey | "PI_SUBAGENT_PI_BIN" | "PI_CODING_AGENT_DIR";

export function fakePiOverlay<const K extends string = never>(
  { agentDir, script, log, capture }: Partial<Pick<DispatchEnv, "agentDir" | "script" | "log" | "capture">> = {},
  extra?: Readonly<Partial<Record<K, string>>>,
): Readonly<Partial<Record<FakePiOverlayKey | K, string>>> {
  const overlay: Partial<Record<FakePiOverlayKey | K, string>> = {};
  overlay.PI_SUBAGENT_PI_BIN = FAKE_PI;
  if (agentDir !== undefined) overlay.PI_CODING_AGENT_DIR = agentDir;
  if (script !== undefined) overlay[FAKE_PI_ENV.SCRIPT] = script;
  if (log !== undefined) overlay[FAKE_PI_ENV.LOG] = log;
  if (capture !== undefined) overlay[FAKE_PI_ENV.CAPTURE] = capture;
  Object.assign(overlay, extra);
  return overlay;
}

import { withEnv } from "./env.ts";
export { applyEnv, withEnv } from "./env.ts";

export async function loadExtension(api: FakeExtensionApi = makeFakeExtensionApi()): Promise<FakeExtensionApi> {
  const mod = await importSrc<typeof import("../../extensions/subagent/index.ts")>(SRC_FILES.EXTENSION_ENTRY);
  mod.default(asExtensionApi(api.pi));
  return api;
}

export async function startSession(state: FakeExtensionApi["state"], ctx: FakeCtxCore): Promise<void> {
  const event: SessionStartEvent = { type: "session_start", reason: "startup" };
  for (const h of state.sessionStartHandlers) await h(event, asExtensionContext(ctx));
}

export function spawnCount(log: LogPath): number {
  return fs.readFileSync(log, "utf-8").split("\n").filter((l) => l.includes(" start ")).length;
}

export function spawnCountOf(env: DispatchEnv): number {
  if (env.log === undefined) throw new Error("dispatch env has no spawn log");
  return spawnCount(env.log);
}

export function readCaptures(capture: CapturePath): readonly FakePiCapture[] {
  return fs.readFileSync(capture, "utf-8").split("\n").filter(Boolean).map(parseFakePiCapture);
}

export function extensionArgs(argv: readonly string[]): string[] {
  return argv.flatMap((a, i) => (argv[i - 1] === "-e" ? [a] : []));
}

export function modelOf(argv: readonly string[]): string | null {
  const i = argv.indexOf("--model");
  return i === -1 ? null : (argv[i + 1] ?? null);
}

export interface DispatchOnceResult {
  readonly out: AgentToolResult<SubagentDetails>;
  readonly text: string;
  readonly details: SubagentDetails;
  readonly argvs: readonly (readonly string[])[];
  readonly notices: readonly FakeNotice[];
}

function toOnceResult(out: AgentToolResult<SubagentDetails>): Pick<DispatchOnceResult, "out" | "text" | "details"> {
  const first = out.content[0];
  if (first === undefined || first.type !== "text") throw new Error("subagent result has no text content");
  return { out, text: first.text, details: parseSubagentDetails(out.details) };
}

export interface DispatchOnceExtras {
  readonly signal?: AbortSignal;
  readonly onUpdate?: NonNullable<Parameters<SubagentTool["execute"]>[3]>;
  readonly overlay?: Readonly<Record<string, string>>;
}

export async function dispatchOnce(env: DispatchEnv, params: SubagentParams, ctx: FakeCtxOptions = {}, { signal, onUpdate, overlay: extraOverlay }: DispatchOnceExtras = {}): Promise<DispatchOnceResult> {
  const overlay = fakePiOverlay(env, extraOverlay);
  return withEnv(overlay, async () => {
    const api = await loadExtension();
    const tool = requireTool(api.state);
    const fakeCtx = makeFakeCtx({ cwd: env.project, ...ctx });
    const out = await tool.execute("c", params, signal, onUpdate, asToolContext(fakeCtx));
    return {
      ...toOnceResult(out),
      notices: fakeCtx.notices,
      argvs: env.capture ? readCaptures(env.capture).map((c) => c.argv) : [],
    };
  });
}

export interface OpenSession {
  readonly state: FakeExtensionApi["state"];
  readonly ctx: FakeCtx;
  readonly notes: readonly string[];
  readonly description: string;
  run(tasks: NonNullable<SubagentParams["tasks"]>, params?: Omit<SubagentParams, "tasks">): Promise<Pick<DispatchOnceResult, "out" | "text" | "details">>;
}

export async function openSession(env: DispatchEnv, ctxOptions: FakeCtxOptions = {}): Promise<OpenSession> {
  const overlay = fakePiOverlay(env);
  return withEnv(overlay, async () => {
    const { state } = await loadExtension();
    const ctx = makeFakeCtx({ cwd: env.project, ...ctxOptions });
    await startSession(state, ctx);
    return {
      state,
      ctx,
      get notes(): readonly string[] {
        return ctx.notices.map((n) => n.message);
      },
      get description(): string {
        return requireTool(state).description;
      },
      run: (tasks, params = {}) =>
        withEnv(overlay, async () => toOnceResult(await requireTool(state).execute("c", { tasks, ...params }, undefined, undefined, asToolContext(ctx)))),
    };
  });
}

export type DispatchTasks = NonNullable<SubagentParams["tasks"]>;

export interface DispatchExtra {
  readonly params?: Omit<SubagentParams, "tasks">;
  readonly ctx?: FakeCtxOptions;
}

export async function dispatchCounted(env: DispatchEnv, tasks: DispatchTasks, { params = {}, ctx = {} }: DispatchExtra = {}): Promise<DispatchOnceResult & { readonly spawned: number }> {
  const r = await dispatchOnce(env, { tasks, ...params }, ctx);
  return { ...r, spawned: spawnCountOf(env) };
}

export function fakePiEnvFor(env: DispatchEnv): Record<string, string> {
  if (env.capture === undefined) throw new Error("dispatch env has no capture file");
  return { [FAKE_PI_ENV.SCRIPT]: env.script, [FAKE_PI_ENV.CAPTURE]: env.capture };
}

export function capturesOf(env: DispatchEnv): readonly FakePiCapture[] {
  if (env.capture === undefined) throw new Error("dispatch env has no capture file");
  return readCaptures(env.capture);
}
