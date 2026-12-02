import { DEFAULT_CONFIG, limitsFromConfig, type LoadedConfig } from "../../extensions/subagent/shared/config.ts";
import { encodeNestingContext, type BudgetHandle, type NestingContext } from "../../extensions/subagent/shared/nesting.ts";

export interface NestingFixture {
  readonly parentPid: number;
  readonly tag: string;
  readonly budget: BudgetHandle | null;
  readonly tempDir?: string;
}

export function nestingContext(f: NestingFixture): NestingContext {
  const cfg: LoadedConfig = { base: DEFAULT_CONFIG, overrides: {}, sourcePath: null, forAgent: () => DEFAULT_CONFIG };
  return {
    version: 2,
    parentPid: f.parentPid,
    tag: f.tag,
    remainingDepth: 1,
    budget: f.budget,
    deadlineAt: Date.now() + 600_000,
    toolIdleMs: 60_000,
    containmentRoot: "/tmp",
    restrictedByAllowlist: false,
    trusted: false,
    profile: { tools: ["read", "subagent"], blockedSets: {}, cliConfigs: {}, skills: [], extensions: [], model: null },
    limits: limitsFromConfig(cfg),
  };
}

export function nestingEnv(f: NestingFixture): Record<string, string> {
  return {
    PI_SUBAGENT_PARENT_PID: String(f.parentPid),
    PI_SUBAGENT_TAG: f.tag,
    ...(f.tempDir ? { PI_SUBAGENT_TEMP_DIR: f.tempDir } : {}),
    PI_SUBAGENT_NESTING: encodeNestingContext(nestingContext(f)),
  };
}
