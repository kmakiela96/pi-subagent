import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { findViolations } from "../support/no-any-scan.ts";

const TESTS_ROOT = fileURLToPath(new URL("..", import.meta.url));

function listTs(dir: string): string[] {
	const found: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === "node_modules") continue;
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) found.push(...listTs(full));
		else if (entry.name.endsWith(".ts")) found.push(full);
	}
	return found.sort();
}

const A = "an" + "y";

test("no-any tokenizer flags explicit any in code positions", () => {
	for (const snippet of [
		`const x: ${A} = 1;`,
		`let x: Record<string, ${A}>;`,
		`let x: ${A} | string;`,
		`let x: string | ${A};`,
		`let x: Array<${A}>;`,
		`const x = y as ${A};`,
	]) {
		assert.equal(findViolations(snippet).length, 1, snippet);
	}
});

test("no-any tokenizer ignores comments, strings and templates", () => {
	for (const snippet of [
		`// ${A} thing`,
		`/* ${A}\n${A} */ const x = 1;`,
		`const s = "${A}";`,
		`const s = '${A}';`,
		"const s = `${A} body\n${A}`;",
		"const s = `a ${\"" + A + "\"} b`;",
		`const many = 1; const company = 2;`,
	]) {
		assert.deepEqual(findViolations(snippet), [], snippet);
	}
});

test("no-any tokenizer handles regex literals", () => {
	assert.deepEqual(findViolations("const r = /`/;\nlet x: " + A + ";\nconst t = ``;"), ["2: explicit any"]);
	assert.deepEqual(findViolations("const r = /'/;\nlet x: " + A + ";"), ["2: explicit any"]);
	assert.deepEqual(findViolations('const r = /"/g;\nlet x: ' + A + ";"), ["2: explicit any"]);
	assert.deepEqual(findViolations(`const r = /${A}/;`), []);
	assert.deepEqual(findViolations(`const q = a / b; let x: ${A}; const z = c / d;`).length, 1);
});

test("no-any tokenizer handles nested templates and comments in substitutions", () => {
	assert.deepEqual(findViolations("const s = `a ${ `b ${ \"" + A + "\" } c` } d`;"), []);
	assert.deepEqual(findViolations("const s = `a ${ /* } " + A + " */ 1 } b`;\nlet x: " + A + ";"), ["2: explicit any"]);
	assert.deepEqual(findViolations("const s = `a ${ { k: 1 }.k } " + A + "`;\nlet x: " + A + ";"), ["2: explicit any"]);
});

test("no-any tokenizer tolerates unterminated constructs at EOF", () => {
	assert.deepEqual(findViolations(`/* ${A} never closed`), []);
	assert.deepEqual(findViolations(`const s = "${A}`), []);
	assert.deepEqual(findViolations("const s = `" + A), []);
});

test("no-any tokenizer reports the right line after multi-line constructs", () => {
	assert.deepEqual(findViolations(`/* a\nb */\nconst s = \`x\ny\`;\nlet z: ${A};`), ["5: explicit any"]);
});

test("no-any tokenizer polices ts directives", () => {
	const ignore = "@ts-" + "ignore";
	const nocheck = "@ts-" + "nocheck";
	const expect = "@ts-expect-" + "error";
	assert.equal(findViolations(`// ${ignore}\nx();`).length, 1);
	assert.equal(findViolations(`// ${nocheck}`).length, 1);
	assert.equal(findViolations(`// ${expect}\nx();`).length, 1);
	assert.equal(findViolations(`// ${expect}:\nx();`).length, 1);
	assert.equal(findViolations(`/* ${expect}: */ x();`).length, 1);
	assert.equal(findViolations(`/* ${expect}: why */ x();`).length, 0);
	assert.equal(findViolations(`// ${expect}: needs a cast\nx();`).length, 0);
});

test("no explicit any or unreasoned ts directives under tests/**/*.ts", () => {
	const hits: string[] = [];
	for (const file of listTs(TESTS_ROOT)) {
		for (const v of findViolations(readFileSync(file, "utf-8"))) {
			hits.push(`${path.relative(TESTS_ROOT, file)}:${v}`);
		}
	}
	assert.deepEqual(hits, []);
});
