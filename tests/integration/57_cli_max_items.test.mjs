import test from "node:test";
import assert from "node:assert/strict";
import { importSrc } from "../support/src.mjs";

const cfg = await importSrc("cli/config.ts");
const tpl = await importSrc("cli/template.ts");
const matcher = await importSrc("cli/matcher.ts");

test("args schema maxItems is 100 and equals MAX_ARGS", () => {
	assert.equal(tpl.cliParams.properties.args.maxItems, 100);
	assert.equal(cfg.MAX_ARGS, 100);
	assert.equal(matcher.MAX_ARGS, 100);
});

test("registered tool schema carries maxItems 100", () => {
	const tools = [];
	tpl.installCliTool(
		{ registerTool: (t) => tools.push(t), on() {} },
		"fx",
		{ binary: "/bin/true", description: "d", subcommands: { version: {} } },
		"/bin/true",
	);
	assert.equal(tools[0].parameters.properties.args.maxItems, 100);
});
