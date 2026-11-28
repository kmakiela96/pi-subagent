import path from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "./paths.mjs";

export const SRC_ROOT = path.join(REPO_ROOT, "extensions/subagent");

export function SRC(rel = "") {
  return path.join(SRC_ROOT, rel);
}

export function importSrc(rel) {
  return import(pathToFileURL(path.isAbsolute(rel) ? rel : SRC(rel)).href);
}

export const EXTENSION_ENTRY = SRC("index.ts");
export const RUNTIME = SRC("subagent-runtime.ts");
export const GUARD = SRC("parent-guard.ts");
export const DISPATCH = SRC("dispatch.ts");
export const REGISTRY = SRC("tool-templates/registry.ts");
export const TEMPLATES_DIR = SRC("tool-templates/templates");
export const WRITE_TEMPLATE = SRC("tool-templates/templates/write.ts");
export const CONFIG = SRC("shared/config.ts");
export const ESCAPE_HATCHES = SRC("policy/escape-hatches.ts");
export const CONFLICT_RULE = SRC("policy/conflict-rule.ts");
export const TREE = SRC("process/tree.ts");
export const LIFECYCLE = SRC("process/lifecycle.ts");
export const WATCHDOG = SRC("process/watchdog.ts");
export const AGENTS = SRC("agents/discovery.ts");
export const VALIDATION = SRC("agents/validation.ts");
export const OUTPUT = SRC("run/output.ts");
export const CHILD_EVENT = SRC("run/child-event.ts");
export const SCAFFOLD = SRC("scaffold/scaffold.ts");
export const SCAFFOLD_ENTRY = SRC("scaffold/entry.ts");
