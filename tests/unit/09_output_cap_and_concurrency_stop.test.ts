import test from "node:test";
import assert from "node:assert/strict";
import { importSrc, SRC_FILES } from "../support/src.ts";

const { mapWithConcurrency } = await importSrc<typeof import("../../extensions/subagent/dispatch.ts")>(SRC_FILES.DISPATCH);

test("Bug 6: mapWithConcurrency stops dequeuing once stopReason() fires, and reports skipped tasks via onSkipped", async () => {
  const started: number[] = [];
  let stop = false;

  const items = [1, 2, 3, 4];
  const results = await mapWithConcurrency(
    items,
    1,
    async (item) => {
      started.push(item);
      if (item === 1) stop = true;
      await new Promise((r) => setTimeout(r, 10));
      return `ran:${item}`;
    },
    {
      stopReason: () => (stop ? "timeout:batchAbsoluteMs" : null),
      onSkipped: (item, _i, reason) => `skipped:${item}:${reason}`,
    },
  );

  assert.deepEqual(started, [1], "expected only the first task to ever actually start once stopReason() fired");
  assert.equal(results[0], "ran:1");
  assert.deepEqual(
    results.slice(1),
    ["skipped:2:timeout:batchAbsoluteMs", "skipped:3:timeout:batchAbsoluteMs", "skipped:4:timeout:batchAbsoluteMs"],
    "expected every task after the deadline fired to be reported via onSkipped rather than spawned",
  );
});
