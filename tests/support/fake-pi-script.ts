import { AssertionError } from "node:assert";
import type { ChildMessage } from "./types.ts";
import type { ToolResultPayload } from "./events.ts";

export type FakePiChunk =
  | string
  | { readonly prefix?: string; readonly repeat?: string; readonly count?: number; readonly suffix?: string };

export interface FakePiScript {
  readonly chunks: readonly FakePiChunk[];
  readonly exitCode?: number;
  readonly delayMsBetweenChunks?: number;
  readonly hangMs?: number;
  readonly leakPipeMs?: number;
}

export interface FakePiCapture {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export const FAKE_PI_ENV = {
  SCRIPT: "FAKE_PI_SCRIPT",
  LOG: "FAKE_PI_LOG",
  CAPTURE: "FAKE_PI_CAPTURE",
  LEAK_PID_FILE: "FAKE_PI_LEAK_PID_FILE",
} as const;

export type FakePiEnvKey = (typeof FAKE_PI_ENV)[keyof typeof FAKE_PI_ENV];

function fail(at: string, expected: string, found: unknown): never {
  throw new AssertionError({ message: `${at}: expected ${expected}, found ${JSON.stringify(found) ?? String(found)}` });
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function optNum(o: Record<string, unknown>, key: string, at: string): number | undefined {
  const v = o[key];
  if (v === undefined) return undefined;
  if (typeof v !== "number") fail(`${at}.${key}`, "a number", v);
  return v;
}

function optStr(o: Record<string, unknown>, key: string, at: string): string | undefined {
  const v = o[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string") fail(`${at}.${key}`, "a string", v);
  return v;
}

function parseChunk(v: unknown, at: string): FakePiChunk {
  if (typeof v === "string") return v;
  if (!isRecord(v)) return fail(at, "a string or chunk object", v);
  return {
    prefix: optStr(v, "prefix", at),
    repeat: optStr(v, "repeat", at),
    count: optNum(v, "count", at),
    suffix: optStr(v, "suffix", at),
  };
}

export function parseFakePiScript(v: unknown): FakePiScript {
  if (!isRecord(v)) return fail("script", "an object", v);
  const rawChunks = v["chunks"] ?? [];
  if (!Array.isArray(rawChunks)) return fail("script.chunks", "an array", rawChunks);
  const chunks = rawChunks.map((c: unknown, i) => parseChunk(c, `script.chunks[${i}]`));
  return {
    chunks,
    exitCode: optNum(v, "exitCode", "script"),
    delayMsBetweenChunks: optNum(v, "delayMsBetweenChunks", "script"),
    hangMs: optNum(v, "hangMs", "script"),
    leakPipeMs: optNum(v, "leakPipeMs", "script"),
  };
}

export function parseFakePiCapture(line: string): FakePiCapture {
  const parsed: unknown = JSON.parse(line);
  if (!isRecord(parsed)) return fail("capture", "an object", parsed);
  const argv = parsed["argv"];
  if (!Array.isArray(argv)) return fail("capture.argv", "an array", argv);
  const checkedArgv = argv.map((a: unknown, i) => (typeof a === "string" ? a : fail(`capture.argv[${i}]`, "a string", a)));
  const env = parsed["env"];
  if (!isRecord(env)) return fail("capture.env", "an object", env);
  const checkedEnv: Record<string, string> = {};
  for (const [k, val] of Object.entries(env)) {
    if (typeof val !== "string") fail(`capture.env.${k}`, "a string", val);
    checkedEnv[k] = val;
  }
  return { argv: checkedArgv, env: checkedEnv };
}

function line(obj: object): string {
  return `${JSON.stringify(obj)}\n`;
}

export const ev = {
  messageStart: (): string => line({ type: "message_start" }),
  messageEnd: (text = "done", extra?: Partial<ChildMessage>): string =>
    line({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], ...extra } }),
  textDelta: (delta: string): string =>
    line({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } }),
  toolStart: (toolName: string, args: Readonly<Record<string, unknown>> = {}, toolCallId = "call-1"): string =>
    line({ type: "tool_execution_start", toolCallId, toolName, args }),
  toolEnd: (toolName: string, result: ToolResultPayload, isError = false, toolCallId = "call-1"): string =>
    line({ type: "tool_execution_end", toolCallId, toolName, isError, result }),
} as const;

export const MESSAGE_START = ev.messageStart();

export function messageEnd(text = "done"): string {
  return ev.messageEnd(text);
}

export function messageScript(over: Partial<FakePiScript> = {}): FakePiScript {
  return { chunks: [MESSAGE_START, messageEnd()], exitCode: 0, delayMsBetweenChunks: 0, ...over };
}
