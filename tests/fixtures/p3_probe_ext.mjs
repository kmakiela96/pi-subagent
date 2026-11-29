// @ts-check
import { writeFileSync } from "node:fs";
const NAME = "p3probe";
/** @param {import("@earendil-works/pi-coding-agent").ExtensionAPI} pi */
export default function (pi) {
  pi.registerTool({
    name: NAME,
    label: NAME,
    description: "P3DESC_MARKER description text",
    promptSnippet: "P3SNIPPET_MARKER snippet text",
    promptGuidelines: ["P3GUIDE_MARKER guideline text"],
    parameters: { type: "object", properties: {} },
    async execute() { return { content: [{ type: "text", text: "x" }], details: undefined }; },
  });
  const out = process.env.P3_OUT ?? "";
  /** @type {Record<string, unknown>} */
  const state = {};
  pi.on("session_start", () => {
    state.active = pi.getActiveTools();
    state.all = pi.getAllTools().map((x) => ({ name: x.name, path: x.sourceInfo?.path, source: x.sourceInfo?.source, scope: x.sourceInfo?.scope }));
    if (process.env.P3_DEACTIVATE) pi.setActiveTools(pi.getActiveTools().filter((n) => n !== NAME));
    state.activeAfter = pi.getActiveTools();
  });
  pi.on("before_provider_request", (event) => {
    state.payload = event.payload;
    writeFileSync(out, JSON.stringify(state));
    setTimeout(() => process.exit(0), 50);
  });
}
