import test from "node:test";
import assert from "node:assert/strict";
import { MAX_ARGS as CONFIG_MAX_ARGS } from "../../extensions/subagent/cli/config.ts";
import { MAX_ARGS as MATCHER_MAX_ARGS } from "../../extensions/subagent/cli/matcher.ts";
import { cliParams } from "../../extensions/subagent/cli/template.ts";
import { installFakeCliTool, parseArgsSchema } from "../support/cli-tool.ts";

test("args schema maxItems is 100 and equals MAX_ARGS", () => {
	assert.equal(parseArgsSchema(cliParams).maxItems, 100);
	assert.equal(CONFIG_MAX_ARGS, 100);
	assert.equal(MATCHER_MAX_ARGS, 100);
});

test("registered tool schema carries maxItems 100", () => {
	const tool = installFakeCliTool("fx", { binary: "/bin/true", description: "d", subcommands: { version: {} } }, "/bin/true");
	assert.equal(parseArgsSchema(tool.parameters).maxItems, 100);
});
