import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Static } from "typebox";
import { DEFAULT_CONFIG, type ConfigSchema } from "../../extensions/subagent/shared/config.ts";
import type { ResolvedConfig, Timeouts } from "./types.ts";
import type { AbsDir } from "./paths.ts";

export type SubagentJson = Static<typeof ConfigSchema>;

export type ConfigOverrides = Partial<Omit<ResolvedConfig, "timeouts">> & { readonly timeouts?: Partial<Timeouts> };

export function makeResolvedConfig(overrides: ConfigOverrides = {}): ResolvedConfig {
  const { timeouts, ...rest } = overrides;
  return {
    ...structuredClone(DEFAULT_CONFIG),
    ...rest,
    timeouts: { ...DEFAULT_CONFIG.timeouts, ...timeouts },
  };
}

export function writeGlobalConfig(agentDir: AbsDir | string, cfg: SubagentJson): string {
  const dir = path.join(agentDir, "extensions");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "subagent.json");
  writeFileSync(file, JSON.stringify(cfg));
  return file;
}
