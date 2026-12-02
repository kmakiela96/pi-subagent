import path from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "./paths.ts";

declare const SrcAbsBrand: unique symbol;
export type SrcAbsPath = string & { readonly [SrcAbsBrand]: true };

export const SRC_ROOT: string = path.join(REPO_ROOT, "extensions/subagent");

export const SRC_FILES = {
  EXTENSION_ENTRY: "index.ts",
  RUNTIME: "subagent-runtime.ts",
  GUARD: "parent-guard.ts",
  DISPATCH: "dispatch.ts",
  REGISTRY: "tool-templates/registry.ts",
  WRITE_TEMPLATE: "tool-templates/templates/write.ts",
  CONFIG: "shared/config.ts",
  ESCAPE_HATCHES: "policy/escape-hatches.ts",
  CONFLICT_RULE: "policy/conflict-rule.ts",
  TREE: "process/tree.ts",
  BUDGET_OWNER: "process/budget-owner.ts",
  NESTING: "shared/nesting.ts",
  LIFECYCLE: "process/lifecycle.ts",
  WATCHDOG: "process/watchdog.ts",
  AGENTS: "agents/discovery.ts",
  VALIDATION: "agents/validation.ts",
  OUTPUT: "run/output.ts",
  CHILD_EVENT: "run/child-event.ts",
  SCAFFOLD: "scaffold/scaffold.ts",
  SCAFFOLD_ENTRY: "scaffold/entry.ts",
  CLI_CONFIG: "cli/config.ts",
  CLI_TEMPLATE: "cli/template.ts",
} as const satisfies Record<string, `${string}.ts`>;

export type SrcPath = (typeof SRC_FILES)[keyof typeof SRC_FILES];

export function SRC(rel: SrcPath | "" = ""): SrcAbsPath {
  return path.join(SRC_ROOT, rel) as SrcAbsPath;
}

export function importSrc<M extends object>(rel: SrcPath | SrcAbsPath, query = ""): Promise<M> {
  const abs: string = path.isAbsolute(rel) ? rel : path.join(SRC_ROOT, rel);
  const href = pathToFileURL(abs).href + query;
  const loaded: Promise<unknown> = import(href);
  return loaded.then((mod) => mod as M);
}

export const EXTENSION_ENTRY = SRC(SRC_FILES.EXTENSION_ENTRY);
export const RUNTIME = SRC(SRC_FILES.RUNTIME);
export const GUARD = SRC(SRC_FILES.GUARD);
export const DISPATCH = SRC(SRC_FILES.DISPATCH);
export const REGISTRY = SRC(SRC_FILES.REGISTRY);
export const TEMPLATES_DIR: string = path.join(SRC_ROOT, "tool-templates/templates");
export const WRITE_TEMPLATE = SRC(SRC_FILES.WRITE_TEMPLATE);
export const CONFIG = SRC(SRC_FILES.CONFIG);
export const ESCAPE_HATCHES = SRC(SRC_FILES.ESCAPE_HATCHES);
export const CONFLICT_RULE = SRC(SRC_FILES.CONFLICT_RULE);
export const TREE = SRC(SRC_FILES.TREE);
export const BUDGET_OWNER = SRC(SRC_FILES.BUDGET_OWNER);
export const NESTING = SRC(SRC_FILES.NESTING);
export const LIFECYCLE = SRC(SRC_FILES.LIFECYCLE);
export const WATCHDOG = SRC(SRC_FILES.WATCHDOG);
export const AGENTS = SRC(SRC_FILES.AGENTS);
export const VALIDATION = SRC(SRC_FILES.VALIDATION);
export const OUTPUT = SRC(SRC_FILES.OUTPUT);
export const CHILD_EVENT = SRC(SRC_FILES.CHILD_EVENT);
export const SCAFFOLD = SRC(SRC_FILES.SCAFFOLD);
export const SCAFFOLD_ENTRY = SRC(SRC_FILES.SCAFFOLD_ENTRY);
export const CLI_CONFIG = SRC(SRC_FILES.CLI_CONFIG);
export const CLI_TEMPLATE = SRC(SRC_FILES.CLI_TEMPLATE);
