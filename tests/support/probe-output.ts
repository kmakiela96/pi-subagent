import { readFileSync } from "node:fs";
import { AssertionError } from "node:assert";
import { isRecord, type JsonRecord } from "./events.ts";

export function readJsonFile(file: string): unknown {
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  return parsed;
}

function fail(at: string, expected: string, found: unknown): never {
  throw new AssertionError({ message: `${at}: expected ${expected}, found ${JSON.stringify(found) ?? String(found)}` });
}

function rec(v: unknown, at: string): JsonRecord {
  return isRecord(v) ? v : fail(at, "an object", v);
}

function optStr(o: JsonRecord, k: string, at: string): string | undefined {
  const v = o[k];
  if (v === undefined) return undefined;
  return typeof v === "string" ? v : fail(`${at}.${k}`, "a string", v);
}

function reqStr(o: JsonRecord, k: string, at: string): string {
  return optStr(o, k, at) ?? fail(`${at}.${k}`, "a string", undefined);
}

function strArr(v: unknown, at: string): string[] {
  if (!Array.isArray(v)) return fail(at, "an array of strings", v);
  return v.map((x: unknown, i) => (typeof x === "string" ? x : fail(`${at}[${i}]`, "a string", x)));
}

export const DEFERRED_PLACEHOLDER = "__pi_deferred_placeholder__";

export type ProviderPayload = Readonly<Record<string, unknown>>;

export interface RegistryEntry {
  readonly name: string;
  readonly path: string | undefined;
  readonly source: string | undefined;
  readonly scope: string | undefined;
}

export interface CaptureProbeState {
  readonly active: string[];
  readonly all: readonly RegistryEntry[];
  readonly activeAfter: string[] | undefined;
  readonly payload: ProviderPayload;
}

export function parseCaptureProbeState(raw: unknown): CaptureProbeState {
  const o = rec(raw, "probe");
  const all = o["all"];
  if (!Array.isArray(all)) return fail("probe.all", "an array", all);
  return {
    active: strArr(o["active"], "probe.active"),
    all: all.map((x: unknown, i): RegistryEntry => {
      const e = rec(x, `probe.all[${i}]`);
      const at = `probe.all[${i}]`;
      return { name: reqStr(e, "name", at), path: optStr(e, "path", at), source: optStr(e, "source", at), scope: optStr(e, "scope", at) };
    }),
    activeAfter: o["activeAfter"] === undefined ? undefined : strArr(o["activeAfter"], "probe.activeAfter"),
    payload: rec(o["payload"], "probe.payload"),
  };
}

function nameOfToolEntry(x: unknown): string | undefined {
  if (!isRecord(x)) return undefined;
  if (typeof x["name"] === "string") return x["name"];
  const fn = x["function"];
  if (isRecord(fn) && typeof fn["name"] === "string") return fn["name"];
  const decls = x["function_declarations"];
  const first: unknown = Array.isArray(decls) ? decls[0] : undefined;
  return isRecord(first) && typeof first["name"] === "string" ? first["name"] : undefined;
}

export function payloadTools(payload: ProviderPayload): readonly unknown[] {
  const tools = payload["tools"];
  return Array.isArray(tools) ? tools : [];
}

export function payloadToolNames(payload: ProviderPayload): (string | undefined)[] {
  return payloadTools(payload).map(nameOfToolEntry);
}

export function payloadSystemText(payload: ProviderPayload): string {
  const direct: unknown = payload["system"] ?? payload["instructions"];
  const messages = payload["messages"];
  const found: unknown = Array.isArray(messages) ? messages.find((m: unknown) => isRecord(m) && (m["role"] === "system" || m["role"] === "developer")) : undefined;
  const s: unknown = direct ?? (isRecord(found) ? found["content"] : undefined);
  if (typeof s === "string") return s;
  if (Array.isArray(s)) return s.map((b: unknown) => (typeof b === "string" ? b : isRecord(b) && typeof b["text"] === "string" ? b["text"] : "")).join("\n");
  return JSON.stringify(s ?? "");
}
