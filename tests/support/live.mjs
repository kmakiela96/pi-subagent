import test from "node:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { RUNTIME, REGISTRY } from "./src.mjs";

const PROVIDER_ENV_KEYS = [
  "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY",
  "AWS_ACCESS_KEY_ID", "AWS_PROFILE", "AZURE_OPENAI_API_KEY", "MISTRAL_API_KEY", "GROQ_API_KEY", "XAI_API_KEY",
];

export function hasCredentials(env = process.env) {
  if (PROVIDER_ENV_KEYS.some((k) => typeof env[k] === "string" && env[k].trim() !== "")) return true;
  const dir = env.PI_CODING_AGENT_DIR || path.join(env.HOME || homedir(), ".pi", "agent");
  try {
    const parsed = JSON.parse(readFileSync(path.join(dir, "auth.json"), "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && Object.keys(parsed).length > 0;
  } catch {
    return false;
  }
}

export function liveTest(name, fn) {
  return test(name, async (t) => {
    if (!hasCredentials()) {
      t.skip("no credentials detected");
      return;
    }
    return fn(t);
  });
}

export function writeNonRegisteringProbe(cwd) {
  const tpl = path.join(cwd, "tpl");
  mkdirSync(tpl);
  writeFileSync(
    path.join(tpl, "write.mjs"),
    `export const configSchema = { type: "object", properties: { blockedPaths: { type: "array", items: { type: "string" } } }, required: ["blockedPaths"], additionalProperties: false };
export const capability = "write";
export function install() {}
`,
  );
  const probe = path.join(cwd, "probe.mjs");
  writeFileSync(
    probe,
    `import { createRuntime } from ${JSON.stringify(RUNTIME)};
import { createTemplateResolver } from ${JSON.stringify(REGISTRY)};
export default createRuntime(createTemplateResolver(${JSON.stringify(tpl)}));
`,
  );
  return probe;
}
