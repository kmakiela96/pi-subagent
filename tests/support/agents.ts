import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Static } from "typebox";
import type { configSchema } from "../../extensions/subagent/tool-templates/templates/write.ts";
import type { AgentDefinition, AgentSource, CliConfig } from "./types.ts";
import type { AbsDir } from "./paths.ts";

export type WriteTemplateConfig = Static<typeof configSchema>;
export type CliConfigInput = CliConfig;

const RAW_JSON: unique symbol = Symbol("raw-json");

export interface RawJson {
  readonly [RAW_JSON]: true;
  readonly value: unknown;
}

export function invalidJson(value: unknown): RawJson {
  return { [RAW_JSON]: true, value };
}

export function isRawJson(v: unknown): v is RawJson {
  return typeof v === "object" && v !== null && RAW_JSON in v;
}

export type FrontmatterValue = string | number | boolean | readonly string[];

export interface AgentSpec {
  readonly description?: string;
  readonly tools?: readonly string[];
  readonly skills?: readonly string[];
  readonly extensions?: readonly string[];
  readonly model?: string;
  readonly contextFiles?: boolean;
  readonly depth?: number;
  readonly body?: string;
  readonly toolConfigs?: Readonly<Record<string, WriteTemplateConfig | RawJson>>;
  readonly cliConfigs?: Readonly<Record<string, CliConfigInput | RawJson>>;
  readonly rawToolFiles?: Readonly<Record<string, string>>;
  readonly localSkills?: Readonly<Record<string, string>>;
  readonly extraFrontmatter?: Readonly<Record<string, FrontmatterValue>>;
  readonly compactToolJson?: boolean;
}

export interface AgentBuildOptions {
  readonly populateConfigs?: boolean;
}

export function renderFrontmatterValue(v: FrontmatterValue): string {
  return typeof v === "object" ? `[${v.join(", ")}]` : JSON.stringify(v);
}

export function renderFrontmatterEntries(fm: Readonly<Record<string, FrontmatterValue>>): string {
  return Object.entries(fm)
    .map(([k, v]) => `${k}: ${renderFrontmatterValue(v)}`)
    .join("\n");
}

function serialize(v: unknown, compact: boolean): string {
  const value = isRawJson(v) ? v.value : v;
  return compact ? JSON.stringify(value) : JSON.stringify(value, null, 2);
}

export interface AgentFiles {
  readonly frontmatter: string;
  readonly body: string;
  readonly rawAgentMd?: string;
  readonly toolJson?: Readonly<Record<string, unknown>>;
  readonly cliJson?: Readonly<Record<string, unknown>>;
  readonly rawToolFiles?: Readonly<Record<string, string>>;
  readonly localSkills?: Readonly<Record<string, string>>;
  readonly compactToolJson?: boolean;
}

export function materializeAgent(root: string, name: string, files: AgentFiles): { dir: string; agentFile: string } {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  const agentFile = path.join(dir, "AGENT.md");
  writeFileSync(agentFile, files.rawAgentMd ?? `---\n${files.frontmatter}\n---\n${files.body}\n`);
  const compact = files.compactToolJson ?? false;
  const toolEntries = Object.entries(files.toolJson ?? {});
  const cliEntries = Object.entries(files.cliJson ?? {});
  const rawEntries = Object.entries(files.rawToolFiles ?? {});
  if (toolEntries.length + cliEntries.length + rawEntries.length > 0) {
    const toolsDir = path.join(dir, "tools");
    mkdirSync(toolsDir, { recursive: true });
    for (const [n, cfg] of toolEntries) writeFileSync(path.join(toolsDir, `${n}.config.json`), serialize(cfg, compact));
    for (const [n, cfg] of cliEntries) writeFileSync(path.join(toolsDir, `${n}.cli.json`), serialize(cfg, false));
    for (const [n, content] of rawEntries) writeFileSync(path.join(toolsDir, n), content);
  }
  for (const [skillName, skillBody] of Object.entries(files.localSkills ?? {})) {
    const skillDir = path.join(dir, "skills", skillName);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(path.join(skillDir, "SKILL.md"), skillBody);
  }
  return { dir, agentFile };
}

export function writeRawAgentMd(root: string, name: string, content: string): { dir: string; agentFile: string } {
  return materializeAgent(root, name, { frontmatter: "", body: "", rawAgentMd: content });
}

function specFrontmatter(spec: AgentSpec): string {
  const lines: (string | null)[] = [
    `description: ${JSON.stringify(spec.description ?? "test agent")}`,
    spec.tools?.length ? `tools: [${spec.tools.join(", ")}]` : null,
    spec.skills?.length ? `skills: [${spec.skills.join(", ")}]` : null,
    spec.extensions?.length ? `extensions: [${spec.extensions.join(", ")}]` : null,
    spec.contextFiles ? "contextFiles: true" : null,
    spec.depth !== undefined ? `depth: ${spec.depth}` : null,
    spec.model ? `model: ${JSON.stringify(spec.model)}` : null,
    spec.extraFrontmatter ? renderFrontmatterEntries(spec.extraFrontmatter) || null : null,
  ];
  return lines.filter((l): l is string => l !== null).join("\n");
}

export function agentDefinition(
  root: AbsDir | string,
  name: string,
  spec: AgentSpec = {},
  source: AgentSource = "user",
  opts: AgentBuildOptions = {},
): AgentDefinition {
  const { dir, agentFile } = materializeAgent(root, name, {
    frontmatter: specFrontmatter(spec),
    body: spec.body ?? "You are a test agent.",
    toolJson: spec.toolConfigs,
    cliJson: spec.cliConfigs,
    rawToolFiles: spec.rawToolFiles,
    localSkills: spec.localSkills,
    compactToolJson: spec.compactToolJson,
  });
  const populate = opts.populateConfigs ?? false;
  return {
    name,
    description: spec.description ?? "test agent",
    model: spec.model,
    tools: [...(spec.tools ?? [])],
    skills: [...(spec.skills ?? [])],
    extensions: [...(spec.extensions ?? [])],
    depth: { kind: "valid", value: spec.depth ?? 0 },
    contextFiles: spec.contextFiles ?? false,
    source,
    dir,
    agentFile,
    toolConfigs: populate ? Object.keys(spec.toolConfigs ?? {}) : [],
    cliConfigs: populate ? Object.keys(spec.cliConfigs ?? {}) : [],
  };
}
