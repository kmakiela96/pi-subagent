// @ts-check
import { writeFileSync } from "node:fs";
/** @param {import("@earendil-works/pi-coding-agent").ExtensionAPI} pi */
export default function (pi) {
  const out = process.env.P3_OUT ?? "";
  /** @type {Record<string, unknown>} */
  const state = {};
  pi.on("session_start", () => {
    state.active = pi.getActiveTools();
    state.all = pi.getAllTools().map((x) => ({ name: x.name, path: x.sourceInfo?.path, source: x.sourceInfo?.source }));
  });
  pi.on("before_provider_request", (event) => {
    state.payload = event.payload;
    writeFileSync(out, JSON.stringify(state));
    setTimeout(() => process.exit(0), 50);
  });
}
