import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { alive } from "../support/lifecycle-scripts.ts";
import { nestedTreeScript, parseTreeReady, type TreeReady } from "../support/nested-tree-script.ts";
import { startNode, waitFor } from "../support/process.ts";

const CLEANUP_BOUND_MS = 20000;

function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    return;
  }
}

async function startTree(t: test.TestContext): Promise<{ top: ReturnType<typeof startNode<TreeReady>>; ready: TreeReady }> {
  const root = mkdtempSync(path.join("/tmp", "pi-n7-"));
  const script = nestedTreeScript();
  const top = startNode(script, parseTreeReady, { TREE_SCRIPT: script, TREE_ROOT: root, ROLE: "top" });
  t.after(async () => {
    const ready = await top.ready.catch(() => undefined);
    if (ready) for (const pid of [ready.mid, ready.leaf, ready.detached, ready.carrier, ready.bystander]) killGroup(pid);
    top.child.kill("SIGKILL");
    await top.exited;
    rmSync(root, { recursive: true, force: true });
  });
  return { top, ready: await top.ready };
}

function descendantsDead(r: TreeReady): boolean {
  return [r.mid, r.leaf, r.tool, r.detached, r.carrier].every((p) => !alive(p));
}

for (const sig of ["SIGTERM", "SIGKILL"] as const) {
  test(`nested: top-level ${sig} kills the tree, removes its temp directories and the owner's budget directory`, async (t) => {
    const { top, ready } = await startTree(t);
    assert.ok(existsSync(ready.ownerDir), "the real owner created its directory");
    assert.match(path.basename(ready.ownerDir), new RegExp(`^pi-sb-${ready.top}-[A-Za-z0-9]{6}$`));
    top.child.kill(sig);
    assert.ok(await waitFor(() => descendantsDead(ready) && !alive(ready.top), CLEANUP_BOUND_MS), "processes survived");
    assert.ok(await waitFor(() => !existsSync(ready.ownerDir), CLEANUP_BOUND_MS), "owner budget directory remains");
    assert.equal(existsSync(ready.midDir), false, "mid temp directory remains");
    assert.equal(existsSync(ready.leafDir), false, "leaf temp directory remains");
  });
}

test("nested: a mid-level SIGKILL reaps its subtree, keeps the owner's budget directory, the top level and an outer process sharing the mid tag", async (t) => {
  const { top, ready } = await startTree(t);
  process.kill(ready.mid, "SIGKILL");
  assert.ok(await waitFor(() => descendantsDead(ready), CLEANUP_BOUND_MS), "descendants of the mid level survived");
  assert.ok(alive(ready.top), "top-level session survives");
  assert.ok(alive(ready.bystander), "outer process carrying the ancestor tag survives");
  assert.ok(existsSync(ready.ownerDir), "a deeper guard removed the owner's budget directory");
  assert.ok(await waitFor(() => !existsSync(ready.leafDir), CLEANUP_BOUND_MS), "leaf temp directory removed");
  top.child.kill("SIGTERM");
  assert.ok(await waitFor(() => !alive(ready.top) && !existsSync(ready.ownerDir), CLEANUP_BOUND_MS), "the owner removes its own directory on exit");
});
