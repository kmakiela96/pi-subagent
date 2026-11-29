import { Type } from "typebox";
import assert, { AssertionError } from "node:assert/strict";
import { installCliTool } from "../../extensions/subagent/cli/template.ts";
import type { CliConfig } from "../../extensions/subagent/cli/config.ts";
import { isRecord } from "./events.ts";
import { makeFakeExtensionApi, asExtensionApi, type RegisteredTool } from "./unit-harness.ts";
import type { AgentToolResult, ExtensionAPI } from "./types.ts";

export function textOf(result: AgentToolResult<unknown>): string {
  const part = result.content[0];
  assert.ok(part !== undefined, "tool result has no content");
  assert.equal(part.type, "text");
  return part.type === "text" ? part.text : "";
}

export function installFakeCliTool(name: string, config: CliConfig, realpath: string): RegisteredTool {
  const api = makeFakeExtensionApi();
  installCliTool(asExtensionApi(api.pi), name, config, realpath);
  const tool = api.state.tools[name];
  assert.ok(tool, `tool ${name} was not registered`);
  return tool;
}

export interface ArgsSchemaView {
  readonly additionalProperties: unknown;
  readonly propertyNames: readonly string[];
  readonly maxItems: unknown;
  readonly itemMaxLength: unknown;
}

function need(v: unknown, path: string): Record<string, unknown> {
  if (!isRecord(v)) throw new AssertionError({ message: `${path} is not an object`, actual: v });
  return v;
}

export function parseArgsSchema(schema: unknown): ArgsSchemaView {
  const root = need(schema, "parameters");
  const properties = need(root["properties"], "parameters.properties");
  const args = need(properties["args"], "parameters.properties.args");
  const items = need(args["items"], "parameters.properties.args.items");
  return {
    additionalProperties: root["additionalProperties"],
    propertyNames: Object.keys(properties),
    maxItems: args["maxItems"],
    itemMaxLength: items["maxLength"],
  };
}

export interface FakeToolOwner {
  readonly name: string;
  readonly sourceInfo: { readonly source: string; readonly path: string };
}

export interface FakeRuntimePi {
  readonly tools: RegisteredTool[];
  readonly handlers: [string, () => void][];
  active: string[];
  all: readonly FakeToolOwner[] | undefined;
  registerTool(tool: RegisteredTool): void;
  on(event: string, handler: () => void): void;
  getActiveTools(): string[];
  getAllTools(): ToolInfo[];
}

type ToolInfo = ReturnType<ExtensionAPI["getAllTools"]>[number];

function toToolInfo(owner: FakeToolOwner): ToolInfo {
  return {
    name: owner.name,
    description: "",
    parameters: Type.Object({}),
    exposure: "direct",
    sourceInfo: { source: owner.sourceInfo.source, path: owner.sourceInfo.path, scope: "temporary", origin: "top-level" },
  };
}

export function makeFakeRuntimePi(ownPath?: string): FakeRuntimePi {
  const pi: FakeRuntimePi = {
    tools: [],
    handlers: [],
    active: [],
    all: undefined,
    registerTool(tool) {
      pi.tools.push(tool);
    },
    on(event, handler) {
      pi.handlers.push([event, handler]);
    },
    getActiveTools: () => pi.active,
    getAllTools: () => (pi.all ?? pi.tools.map((t) => ({ name: t.name, sourceInfo: { source: "cli", path: ownPath ?? "" } }))).map(toToolInfo),
  };
  pi satisfies Pick<ExtensionAPI, "registerTool" | "getActiveTools" | "getAllTools">;
  return pi;
}

export function asRuntimeApi(fake: Pick<FakeRuntimePi, "registerTool" | "on" | "getActiveTools" | "getAllTools">): ExtensionAPI {
  return fake as unknown as ExtensionAPI;
}

export interface ThrowingRuntimePi {
  registerTool(): never;
  on(): never;
}

export function makeForbiddenRuntimePi(): ThrowingRuntimePi {
  return {
    registerTool() {
      throw new Error("must not register");
    },
    on() {
      throw new Error("must not subscribe");
    },
  };
}

export function asForbiddenApi(fake: ThrowingRuntimePi): ExtensionAPI {
  return fake as unknown as ExtensionAPI;
}
