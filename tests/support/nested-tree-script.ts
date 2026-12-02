import { BUDGET_OWNER, GUARD, LIFECYCLE, NESTING, NESTING_FIXTURE, NODE_ARGS } from "./lifecycle-scripts.ts";

export interface TreeReady {
  readonly top: number;
  readonly mid: number;
  readonly leaf: number;
  readonly tool: number;
  readonly detached: number;
  readonly carrier: number;
  readonly bystander: number;
  readonly ownerDir: string;
  readonly midDir: string;
  readonly leafDir: string;
}

export function parseTreeReady(payload: string): TreeReady {
  const rec: unknown = JSON.parse(payload);
  if (typeof rec !== "object" || rec === null) throw new Error("bad READY payload");
  const num = (k: string): number => {
    const v: unknown = Reflect.get(rec, k);
    if (typeof v !== "number") throw new Error(`READY ${k} is not a number`);
    return v;
  };
  const str = (k: string): string => {
    const v: unknown = Reflect.get(rec, k);
    if (typeof v !== "string") throw new Error(`READY ${k} is not a string`);
    return v;
  };
  return {
    top: num("top"),
    mid: num("mid"),
    leaf: num("leaf"),
    tool: num("tool"),
    detached: num("detached"),
    carrier: num("carrier"),
    bystander: num("bystander"),
    ownerDir: str("ownerDir"),
    midDir: str("midDir"),
    leafDir: str("leafDir"),
  };
}

const SPAWN_LEVEL = (child: string) => `
  const dir = fs.mkdtempSync(path.join(root, "pi-subagent-"));
  trackTempDir(dir);
  const tag = process.pid + "-" + randomUUID();
  const c = spawn(process.execPath, ${JSON.stringify([...NODE_ARGS, "--input-type=module", "-e"])}.concat([process.env.TREE_SCRIPT]), {
    detached: true,
    stdio: ["ignore", "pipe", "inherit"],
    env: {
      ...process.env,
      ROLE: ${JSON.stringify(child)},
      MID_TAG: process.env.MID_TAG ?? tag,
      ...nestingEnv({ parentPid: process.pid, tag, budget: handle, tempDir: dir }),
    },
  });
  trackChild(c.pid, tag, path.join(dir, "sessions"));
`;

export function nestedTreeScript(): string {
  return `
    import { spawn } from "node:child_process";
    import { randomUUID } from "node:crypto";
    import fs from "node:fs";
    import path from "node:path";
    const { trackChild, untrackChild, trackTempDir, untrackTempDir } = await import(${JSON.stringify(LIFECYCLE)});
    const { nestingEnv } = await import(${JSON.stringify(NESTING_FIXTURE)});
    process.on("SIGTERM", () => process.exit(143));
    const IDLE = ["-e", "setInterval(() => {}, 1000)"];
    const role = process.env.ROLE ?? "top";
    const root = process.env.TREE_ROOT;
    if (role === "leaf") {
      (await import(${JSON.stringify(GUARD)})).default();
      const tool = spawn("sleep", ["600"], { stdio: "ignore" });
      const det = spawn("sleep", ["600"], { detached: true, stdio: "ignore" });
      const carrier = spawn(process.execPath, IDLE, { stdio: "ignore", env: { ...process.env, PI_SUBAGENT_TAG: process.env.MID_TAG } });
      console.log("LEAF " + JSON.stringify({ leaf: process.pid, tool: tool.pid, detached: det.pid, carrier: carrier.pid, leafDir: process.env.PI_SUBAGENT_TEMP_DIR }));
      setInterval(() => {}, 1000);
    } else if (role === "mid") {
      (await import(${JSON.stringify(GUARD)})).default();
      const { budgetHandleFromEnv } = await import(${JSON.stringify(NESTING)});
      const handle = budgetHandleFromEnv(process.env);
      if (!handle) throw new Error("mid level did not receive a decodable budget handle");
      ${SPAWN_LEVEL("leaf")}
      c.stdout.on("data", (d) => process.stdout.write(String(d).replace("LEAF ", "MIDLEAF ")));
      setInterval(() => {}, 1000);
    } else {
      const { createBudgetOwner } = await import(${JSON.stringify(BUDGET_OWNER)});
      const owner = createBudgetOwner();
      const coordinator = await owner.get({ capacity: 2, leafReserve: 0 });
      const handle = coordinator.handle;
      const ownerDir = path.dirname(handle.socketPath);
      ${SPAWN_LEVEL("mid")}
      const midTag = tag;
      const midDir = dir;
      c.on("exit", () => {
        untrackChild(c.pid);
        untrackTempDir(midDir);
        fs.rmSync(midDir, { recursive: true, force: true });
      });
      let buf = "";
      c.stdout.on("data", (d) => {
        buf += String(d);
        const line = buf.split("\\n").find((l) => l.startsWith("MIDLEAF "));
        if (!line) return;
        buf = "";
        const leaf = JSON.parse(line.slice(8));
        const bystander = spawn(process.execPath, IDLE, { detached: true, stdio: "ignore", env: { ...process.env, PI_SUBAGENT_TAG: midTag } });
        console.log("READY " + JSON.stringify({ top: process.pid, mid: c.pid, bystander: bystander.pid, ownerDir, midDir, ...leaf }));
      });
      setInterval(() => {}, 1000);
    }
  `;
}
