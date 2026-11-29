import assert from "node:assert/strict";

export function at<T>(items: readonly T[], index: number, message = `expected an element at index ${index}`): T {
	const item = items[index];
	assert.ok(item !== undefined, message);
	return item;
}
