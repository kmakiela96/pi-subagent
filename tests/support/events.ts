import { AssertionError } from "node:assert";
import { parseChildEvent } from "../../extensions/subagent/run/child-event.ts";
import type { AgentScope, ChildMessage, DisplayItem, TaskResult, TaskStatus, Timeouts, UsageStats } from "./types.ts";
import type { SubagentDetails } from "../../extensions/subagent/host/render.ts";

export interface ToolResultPayload {
  readonly content: readonly { readonly type: string; readonly text?: string }[];
  readonly isError?: boolean;
  readonly details?: unknown;
}

export type PiEvent =
  | { readonly type: "message_start"; readonly message?: ChildMessage }
  | { readonly type: "message_end"; readonly message: ChildMessage }
  | { readonly type: "message_update"; readonly assistantMessageEvent?: { readonly type?: string; readonly delta?: unknown } }
  | { readonly type: "tool_execution_start"; readonly toolCallId: string; readonly toolName: string; readonly args: Readonly<Record<string, unknown>> }
  | { readonly type: "tool_execution_end"; readonly toolCallId: string; readonly toolName: string; readonly isError: boolean; readonly result: ToolResultPayload }
  | { readonly type: "extension_ui_request"; readonly method: string; readonly message?: string; readonly notifyType?: string }
  | { readonly type: "other"; readonly rawType: string; readonly raw: Readonly<Record<string, unknown>> };

export interface Notification {
  readonly message: string;
  readonly notifyType: string | undefined;
}

export type JsonRecord = Record<string, unknown>;

export function isRecord(v: unknown): v is JsonRecord {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function parseToolResult(v: unknown): ToolResultPayload | undefined {
  if (!isRecord(v) || !Array.isArray(v["content"])) return undefined;
  const content: { type: string; text?: string }[] = [];
  for (const part of v["content"]) {
    if (!isRecord(part)) return undefined;
    const type = str(part["type"]);
    if (type === undefined) return undefined;
    content.push({ type, text: str(part["text"]) });
  }
  const isError = typeof v["isError"] === "boolean" ? v["isError"] : undefined;
  return { content, isError, details: v["details"] };
}

export function parsePiEvent(line: string): PiEvent | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!isRecord(raw)) return undefined;
  const child = parseChildEvent(trimmed);
  const other: PiEvent = { type: "other", rawType: str(raw["type"]) ?? "", raw };
  switch (raw["type"]) {
    case "message_start":
      return { type: "message_start", message: child?.message };
    case "message_end":
      return child?.message ? { type: "message_end", message: child.message } : other;
    case "message_update":
      return { type: "message_update", assistantMessageEvent: child?.assistantMessageEvent };
    case "tool_execution_start": {
      if (child?.toolCallId === undefined || child.toolName === undefined) return other;
      return { type: "tool_execution_start", toolCallId: child.toolCallId, toolName: child.toolName, args: child.args ?? {} };
    }
    case "tool_execution_end": {
      const result = parseToolResult(raw["result"]);
      if (child?.toolCallId === undefined || child.toolName === undefined || typeof raw["isError"] !== "boolean" || result === undefined) return other;
      return { type: "tool_execution_end", toolCallId: child.toolCallId, toolName: child.toolName, isError: raw["isError"], result };
    }
    case "extension_ui_request": {
      const method = str(raw["method"]);
      if (method === undefined) return other;
      return { type: "extension_ui_request", method, message: str(raw["message"]), notifyType: str(raw["notifyType"]) };
    }
    default:
      return other;
  }
}

export function parsePiEvents(stdout: string): PiEvent[] {
  const events: PiEvent[] = [];
  for (const l of stdout.split("\n")) {
    const e = parsePiEvent(l);
    if (e) events.push(e);
  }
  return events;
}

export function eventsOfType<K extends PiEvent["type"]>(evs: readonly PiEvent[], type: K): Extract<PiEvent, { type: K }>[] {
  return evs.filter((e): e is Extract<PiEvent, { type: K }> => e.type === type);
}

export function toolEnds(evs: readonly PiEvent[], toolName: string): Extract<PiEvent, { type: "tool_execution_end" }>[] {
  return eventsOfType(evs, "tool_execution_end").filter((e) => e.toolName === toolName);
}

export function toolStarts(evs: readonly PiEvent[], toolName: string): Extract<PiEvent, { type: "tool_execution_start" }>[] {
  return eventsOfType(evs, "tool_execution_start").filter((e) => e.toolName === toolName);
}

export function notifications(stdout: string): Notification[] {
  return notificationsOf(parsePiEvents(stdout));
}

export function notificationsOf(evs: readonly PiEvent[]): Notification[] {
  return eventsOfType(evs, "extension_ui_request")
    .filter((e) => e.method === "notify" && e.message !== undefined)
    .map((e) => ({ message: e.message ?? "", notifyType: e.notifyType }));
}

const TIMEOUT_KEYS = { idleMs: true, toolIdleMs: true, toolAbsoluteMs: true, batchAbsoluteMs: true } as const satisfies Record<keyof Timeouts, true>;

export function isTimeoutStatus(s: string): s is `timeout:${keyof Timeouts}` {
  return s.startsWith("timeout:") && Object.hasOwn(TIMEOUT_KEYS, s.slice("timeout:".length));
}

export function isTaskStatus(s: string): s is TaskStatus {
  return s === "ok" || s === "failed" || s === "aborted" || s === "load-failure" || isTimeoutStatus(s);
}

function fail(at: string, expected: string, found: unknown): never {
  throw new AssertionError({ message: `${at}: expected ${expected}, found ${JSON.stringify(found) ?? String(found)}` });
}

function rec(v: unknown, at: string): JsonRecord {
  return isRecord(v) ? v : fail(at, "an object", v);
}

function reqStr(o: JsonRecord, k: string, at: string): string {
  const v = o[k];
  return typeof v === "string" ? v : fail(`${at}.${k}`, "a string", v);
}

function reqNum(o: JsonRecord, k: string, at: string): number {
  const v = o[k];
  return typeof v === "number" ? v : fail(`${at}.${k}`, "a number", v);
}

function reqBool(o: JsonRecord, k: string, at: string): boolean {
  const v = o[k];
  return typeof v === "boolean" ? v : fail(`${at}.${k}`, "a boolean", v);
}

function optStr(o: JsonRecord, k: string, at: string): string | undefined {
  const v = o[k];
  if (v === undefined) return undefined;
  return typeof v === "string" ? v : fail(`${at}.${k}`, "a string", v);
}

function strArr(o: JsonRecord, k: string, at: string): string[] {
  const v = o[k];
  if (!Array.isArray(v)) return fail(`${at}.${k}`, "an array of strings", v);
  return v.map((x: unknown, i) => (typeof x === "string" ? x : fail(`${at}.${k}[${i}]`, "a string", x)));
}

function strRec(o: JsonRecord, k: string, at: string): Record<string, string> {
  const r = rec(o[k], `${at}.${k}`);
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(r)) out[key] = typeof val === "string" ? val : fail(`${at}.${k}.${key}`, "a string", val);
  return out;
}

function parseUsage(v: unknown, at: string): UsageStats {
  const o = rec(v, at);
  return {
    input: reqNum(o, "input", at),
    output: reqNum(o, "output", at),
    cacheRead: reqNum(o, "cacheRead", at),
    cacheWrite: reqNum(o, "cacheWrite", at),
    cost: reqNum(o, "cost", at),
    contextTokens: reqNum(o, "contextTokens", at),
    turns: reqNum(o, "turns", at),
    ...(o["incomplete"] === true ? { incomplete: true } : {}),
  };
}

function parseDisplayItem(v: unknown, at: string): DisplayItem {
  const o = rec(v, at);
  if (o["type"] === "text") return { type: "text", text: reqStr(o, "text", at) };
  if (o["type"] === "toolCall") return { type: "toolCall", name: reqStr(o, "name", at), args: rec(o["args"], `${at}.args`) };
  return fail(`${at}.type`, '"text" or "toolCall"', o["type"]);
}

export function parseTaskResult(v: unknown, at = "result"): TaskResult {
  const o = rec(v, at);
  const status = reqStr(o, "status", at);
  if (!isTaskStatus(status)) return fail(`${at}.status`, "a TaskStatus", status);
  const exitCode = o["exitCode"];
  if (exitCode !== null && typeof exitCode !== "number") return fail(`${at}.exitCode`, "a number or null", exitCode);
  const items = o["displayItems"];
  if (!Array.isArray(items)) return fail(`${at}.displayItems`, "an array", items);
  return {
    index: reqNum(o, "index", at),
    agent: reqStr(o, "agent", at),
    task: reqStr(o, "task", at),
    status,
    exitCode,
    elapsedMs: reqNum(o, "elapsedMs", at),
    usage: parseUsage(o["usage"], `${at}.usage`),
    model: optStr(o, "model", at),
    retainedText: reqStr(o, "retainedText", at),
    retainedTruncated: reqBool(o, "retainedTruncated", at),
    displayItems: items.map((d: unknown, i) => parseDisplayItem(d, `${at}.displayItems[${i}]`)),
    stderr: reqStr(o, "stderr", at),
    error: optStr(o, "error", at),
    cwd: optStr(o, "cwd", at),
    viaAllowlist: reqBool(o, "viaAllowlist", at),
    forcedNoContextFiles: reqBool(o, "forcedNoContextFiles", at),
    skillPaths: strArr(o, "skillPaths", at),
    extensionPaths: strArr(o, "extensionPaths", at),
    toolProvenance: strRec(o, "toolProvenance", at),
    cliBinaries: strRec(o, "cliBinaries", at),
    envPins: strRec(o, "envPins", at),
    provenanceNotes: strArr(o, "provenanceNotes", at),
    lastEventAt: reqNum(o, "lastEventAt", at),
    running: reqBool(o, "running", at),
  };
}

function nullableStr(o: JsonRecord, k: string, at: string): string | null {
  const v = o[k];
  if (v === null) return null;
  return typeof v === "string" ? v : fail(`${at}.${k}`, "a string or null", v);
}

export function parseSubagentDetails(details: unknown): SubagentDetails {
  const o = rec(details, "details");
  const scope = reqStr(o, "agentScope", "details");
  const agentScope: AgentScope = scope === "user" || scope === "project" || scope === "both" ? scope : fail("details.agentScope", "user | project | both", scope);
  const results = o["results"];
  if (!Array.isArray(results)) return fail("details.results", "an array", results);
  return {
    agentScope,
    projectAgentsDir: nullableStr(o, "projectAgentsDir", "details"),
    configPath: nullableStr(o, "configPath", "details"),
    results: results.map((r: unknown, i) => parseTaskResult(r, `details.results[${i}]`)),
  };
}
