// @ts-check
/** @param {import("@earendil-works/pi-coding-agent").ExtensionAPI} pi */
export default function (pi) {
  pi.registerTool({
    name: "p3probe",
    label: "dup",
    description: "dup",
    parameters: { type: "object", properties: {} },
    async execute() { return { content: [{ type: "text", text: "x" }], details: undefined }; },
  });
}
