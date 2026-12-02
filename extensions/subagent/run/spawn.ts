import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { AgentDefinition } from "../agents/discovery.ts";
import { readSystemPrompt } from "../agents/discovery.ts";
import { parseChildEvent } from "./child-event.ts";
import type { ResolvedConfig } from "../shared/config.ts";
import { capText } from "./output.ts";
import { addMessageUsage, combineUsage, nestedEntry, type NestedCall, type UsagePhase } from "./usage.ts";
import { emptyUsage, markIncomplete, type DisplayItem, type TaskRequest, type TaskResult, type TaskStatus } from "../shared/types.ts";
import { NESTING_ENV, PARENT_PID_ENV, SESSIONS_FILE_NAME, TAG_ENV, TEMP_DIR_ENV } from "../shared/env.ts";
import { DISPATCHER_TOOL } from "../shared/names.ts";
import { deadlineBounds, effectiveDepth } from "../policy/depth.ts";
import { mustRefuseForToolIdle, toolIdleTooSmallMessage } from "../policy/heartbeat.ts";
import { type BudgetHandle, encodeNestingContext, type RestrictionProfile } from "../shared/nesting.ts";
import { buildChildContext, type DispatchNesting } from "./nesting-context.ts";
import { effectiveModel } from "./effective-model.ts";
import { snapshotProfile } from "./nesting-profile.ts";
import { confirmChildProfile } from "./privilege-edge.ts";
import { acquireSlot, DEADLINE_WHILE_QUEUED, type BudgetAccess, childBudgetHandle } from "./budget-access.ts";
import type { Lease } from "../process/budget-port.ts";
import { trackChild, trackTempDir, untrackChild, untrackTempDir } from "../process/lifecycle.ts";
import { type BudgetName, isSupportedPlatform, POSIX_ONLY_MESSAGE, terminateGroup, Watchdog } from "../process/watchdog.ts";
import { buildExtensionArgs, childEnv, type PiInvocation, wrapTask } from "./invocation.ts";
import { projectCodeRestricted, type ResourceResolution, resolveCwd, resolveResources } from "./resources.ts";
import type { Attribution } from "../policy/cross-list.ts";
import { cliBinaries, computeProvenance, serializeToolProvenance } from "./provenance.ts";
import { errorMessage } from "../shared/errors.ts";

const PIPE_DRAIN_MS = 2000;
const KILL_BACKSTOP_MS = 10000;
const MIN_PARSE_LINE_BYTES = 32 * 1024 * 1024;
const STDERR_TAIL = 8192;

function tailSafe(text: string, max: number): string {
	if (text.length <= max) return text;
	let start = text.length - max;
	const code = text.charCodeAt(start);
	if (code >= 0xdc00 && code <= 0xdfff) start++;
	return text.slice(start);
}

export function newRunningResult(index: number, req: TaskRequest): TaskResult {
	return {
		index,
		agent: req.agent,
		task: req.task,
		status: "failed",
		exitCode: null,
		elapsedMs: 0,
		usage: emptyUsage(),
		retainedText: "",
		retainedTruncated: false,
		displayItems: [],
		stderr: "",
		viaAllowlist: false,
		forcedNoContextFiles: false,
		skillPaths: [],
		extensionPaths: [],
		toolProvenance: {},
		cliBinaries: {},
		envPins: {},
		provenanceNotes: [],
		lastEventAt: Date.now(),
		running: true,
	};
}

export interface RunOptions {
	invocation: PiInvocation;
	agent: AgentDefinition;
	request: TaskRequest;
	index: number;
	parentCwd: string;
	agentDir: string;
	config: ResolvedConfig;
	fallbackModel?: string;
	isModelKnown?: (id: string) => boolean;
	signal?: AbortSignal;
	batchDeadline?: number;
	onUpdate?: () => void;
	result: TaskResult;
	runtimePath?: string;
	validatedTemplateTools?: readonly string[];
	attributions?: Readonly<Record<string, Attribution>>;
	knownExtensionTools?: Readonly<Record<string, readonly string[]>>;
	nesting?: DispatchNesting;
	checkedProfile?: RestrictionProfile;
	budget?: BudgetAccess;
}
function finalTextOf(items: DisplayItem[]): string {
	for (let i = items.length - 1; i >= 0; i--) {
		const item = items[i];
		if (item.type === "text" && item.text.trim()) return item.text;
	}
	return "";
}

async function makeTempDir(): Promise<string> {
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	trackTempDir(dir);
	return dir;
}

async function writeTempPrompt(dir: string, agentName: string, prompt: string): Promise<{ dir: string; file: string }> {
	const safe = agentName.replace(/[^\w.-]+/g, "_");
	const file = path.join(dir, `prompt-${safe}.md`);
	await fs.promises.writeFile(file, prompt, { encoding: "utf-8", mode: 0o600 });
	return { dir, file };
}

function cleanupTemp(dir: string | null): void {
	if (!dir) return;
	untrackTempDir(dir);
	try {
		fs.rmSync(dir, { recursive: true, force: true });
	} catch {

	}
}

export interface SelfPaths {
	resolvesToSelf: (p: string) => boolean;
	runtimePath: string;
	guardPath: string;
	dispatcherPath: string;
}

type NestingEnvResult = { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: string };

function childNestingEnv(
	opts: RunOptions,
	nesting: DispatchNesting,
	input: { readonly depth: number; readonly tag: string; readonly now: number; readonly model: string | null; readonly viaAllowlist: boolean; readonly profile: RestrictionProfile | undefined; readonly budget: BudgetHandle | null },
): NestingEnvResult {
	try {
		return {
			ok: true,
			value: encodeNestingContext(
				buildChildContext({
					nesting,
					effectiveDepth: input.depth,
					parentPid: process.pid,
					tag: input.tag,
					deadline: deadlineBounds(
						{ batchDeadline: opts.batchDeadline ?? input.now + opts.config.timeouts.batchAbsoluteMs, spawnAt: input.now },
						{ toolAbsoluteMs: opts.config.timeouts.toolAbsoluteMs, ownBatchMs: opts.config.timeouts.batchAbsoluteMs },
					),
					toolIdleMs: opts.config.timeouts.toolIdleMs,
					viaAllowlist: input.viaAllowlist,
					profile: input.profile ?? snapshotProfile(opts.agent, input.model),
					budget: input.budget,
				}),
			),
		};
	} catch (e) {
		return { ok: false, error: `agent "${opts.agent.name}": could not build the nesting context for the child, so it was not spawned (${errorMessage(e)})` };
	}
}

export async function runTask(opts: RunOptions, self: SelfPaths): Promise<TaskResult> {
	const startedAt = Date.now();
	try {
		return await runTaskUnguarded(opts, self);
	} catch (e) {
		opts.result.usage = markIncomplete(opts.result.usage);
		return finish(opts.result, { status: "failed", error: errorMessage(e), startedAt });
	}
}

async function runTaskUnguarded(opts: RunOptions, self: SelfPaths): Promise<TaskResult> {
	const { agent, request, config, result } = opts;
	const startedAt = Date.now();

	if (!isSupportedPlatform()) {
		return finish(result, { status: "failed", error: POSIX_ONLY_MESSAGE, startedAt });
	}

	if (request.model !== undefined && (request.model === "" || request.model.startsWith("-"))) {
		result.model = request.model;
		return finish(result, {
			status: "failed",
			error: `agent "${agent.name}": model override "${request.model}" is invalid (must be non-empty and must not start with "-"). Not spawned.`,
			startedAt,
		});
	}
	if (request.model !== undefined && opts.isModelKnown && !opts.isModelKnown(request.model)) {
		const applied = agent.model ?? opts.fallbackModel ?? "the session default";
		result.model = request.model;
		return finish(result, {
			status: "failed",
			error: `agent "${agent.name}": model override "${request.model}" is not available to this session; the model that would otherwise have applied is "${applied}". Not spawned.`,
			startedAt,
		});
	}

	const containment = opts.nesting?.containment ?? { kind: "top-level" as const };
	const cwdRes = resolveCwd(request.cwd, opts.parentCwd, config, containment);
	if (!cwdRes.ok) return finish(result, { status: "failed", error: cwdRes.error, startedAt });
	result.cwd = cwdRes.cwd;
	result.viaAllowlist = cwdRes.viaAllowlist;

	const restrictedCode = projectCodeRestricted(cwdRes, opts.nesting);
	let resources: ResourceResolution;
	try {
		resources = await resolveResources(agent, cwdRes.cwd, opts.agentDir, self.resolvesToSelf, { viaAllowlist: restrictedCode });
	} catch (e) {
		return finish(result, { status: "failed", error: `resource resolution failed: ${errorMessage(e)}`, startedAt });
	}
	if (resources.errors.length > 0) {
		return finish(result, { status: "failed", error: resources.errors.join("; "), startedAt });
	}
	result.skillPaths = resources.skillPaths;
	result.extensionPaths = resources.extensionPaths;
	const provenance = computeProvenance({
		attributions: opts.attributions ?? {},
		extensions: agent.extensions,
		knownExtensionTools: opts.knownExtensionTools,
		identities: resources.extensionIdentities,
	});
	result.toolProvenance = serializeToolProvenance(provenance.toolProvenance);
	result.cliBinaries = cliBinaries(provenance.toolProvenance);
	result.provenanceNotes = provenance.notes;
	result.envPins = provenance.envPins;

	const forcedNoContextFiles = agent.contextFiles && restrictedCode;
	result.forcedNoContextFiles = forcedNoContextFiles;
	const allowContextFiles = agent.contextFiles && !forcedNoContextFiles;

	const model = effectiveModel({ request: request.model, agent: agent.model, fallback: opts.fallbackModel });
	if (model !== null) result.model = model;
	if (model !== null && (model.trim() === "" || model.startsWith("-"))) {
		return finish(result, {
			status: "failed",
			error: `agent "${agent.name}": model "${model}" is invalid (must be non-empty and must not start with "-"). Not spawned.`,
			startedAt,
		});
	}

	const args = [
		...opts.invocation.prefixArgs,
		"-p",
		"--mode",
		"json",
		"--no-session",
		"--no-approve",
		"--no-skills",
		"--no-prompt-templates",
		"--no-themes",
		"--no-extensions",
		"--no-builtin-tools",
	];
	if (!allowContextFiles) args.push("--no-context-files");
	if (model) args.push("--model", model);

	const declaredDepth = agent.depth.kind === "valid" ? agent.depth.value : 0;
	const childDepth = opts.nesting ? effectiveDepth(declaredDepth, opts.nesting.receivedDepth) : 0;
	const mayDispatch = childDepth > 0 && agent.tools.includes(DISPATCHER_TOOL);
	const childTools = mayDispatch ? agent.tools : agent.tools.filter((t) => t !== DISPATCHER_TOOL);
	if (childTools.length > 0) args.push("--tools", childTools.join(","));
	else args.push("--no-tools");
	let hasToolsDir = false;
	try {
		hasToolsDir = fs.readdirSync(path.join(agent.dir, "tools")).length > 0;
	} catch (err) {
		const code = err instanceof Error && "code" in err ? err.code : undefined;
		if (code !== "ENOENT") {
			return finish(result, {
				status: "failed",
				error: `cannot read tools directory of agent "${agent.name}": ${errorMessage(err)}; refusing to spawn`,
				startedAt,
			});
		}
	}
	if (opts.validatedTemplateTools === undefined && hasToolsDir) {
		return finish(result, {
			status: "failed",
			error: `agent "${agent.name}" has a tools directory but no validated tool configuration was provided; refusing to spawn`,
			startedAt,
		});
	}
	const templateBacked = hasToolsDir || (opts.validatedTemplateTools?.length ?? 0) > 0;
	const runtimePath = opts.runtimePath ?? self.runtimePath;
	if (templateBacked && !fs.existsSync(runtimePath)) {
		return finish(result, {
			status: "failed",
			error: `subagent runtime not found at ${runtimePath}; refusing to spawn agent "${agent.name}" without its tool restrictions`,
			startedAt,
		});
	}
	args.push(
		...buildExtensionArgs({
			runtimePath: templateBacked ? runtimePath : null,
			guardPath: self.guardPath,
			dispatcherPath: mayDispatch ? self.dispatcherPath : null,
			extensionPaths: resources.extensionPaths,
		}),
	);
	for (const p of resources.skillPaths) args.push("--skill", p);

	let tempDir: string | null = null;
	let watchdog = null as Watchdog | null;
	let lease: Lease | null = null;
	let childPid: number | undefined;
	let childTag: string | undefined;

	try {
		if (mustRefuseForToolIdle({ effectiveDepth: childDepth, holdsDispatcher: agent.tools.includes(DISPATCHER_TOOL), toolIdleMs: config.timeouts.toolIdleMs })) {
			return finish(result, { status: "failed", error: toolIdleTooSmallMessage(agent.name, config.timeouts.toolIdleMs), startedAt });
		}
		const slot = await acquireSlot(opts.budget, childDepth, agent.name, opts.signal, opts.batchDeadline);
		if (!slot.ok) return finish(result, { status: slot.status, error: slot.error, startedAt });
		lease = slot.lease;
		if (opts.batchDeadline !== undefined && Date.now() >= opts.batchDeadline) {
			return finish(result, { status: "timeout:batchAbsoluteMs", error: DEADLINE_WHILE_QUEUED, startedAt });
		}
		tempDir = await makeTempDir();
		const body = readSystemPrompt(agent).trim();
		if (body) {
			const tmp = await writeTempPrompt(tempDir, agent.name, body);

			args.push("--append-system-prompt", tmp.file);
		}

		const tag = `${process.pid}-${randomUUID()}`;
		childTag = tag;
		const childBudget = mayDispatch && opts.nesting ? await childBudgetHandle(opts.budget, agent.name) : null;
		if (childBudget && !childBudget.ok) return finish(result, { status: "failed", error: childBudget.error, startedAt });
		const nestingResult = mayDispatch && opts.nesting ? childNestingEnv(opts, opts.nesting, { depth: childDepth, tag, now: Date.now(), model, viaAllowlist: cwdRes.viaAllowlist, profile: opts.checkedProfile, budget: childBudget?.handle ?? null }) : undefined;
		if (nestingResult && !nestingResult.ok) return finish(result, { status: "failed", error: nestingResult.error, startedAt });
		const nestingEnv = nestingResult?.value;
		if (opts.nesting && opts.nesting.containment.kind === "inherited") {
			const confirmation = confirmChildProfile({ agent, model, parent: opts.nesting.parentProfile, checked: opts.checkedProfile });
			if (confirmation.kind === "refused") return finish(result, { status: "failed", error: confirmation.message, startedAt });
		}

		let sawMessageStart = false;
		let timedOutBudget: BudgetName | null = null;
		let aborted = false;
		let retained = "";
		let lastAssistantError: string | null = null;
		let spawnError: string | null = null;
		let ownUsage = emptyUsage();
		const nestedCalls = new Map<string, NestedCall>();
		const settleUsage = (o: UsagePhase): void => {
			result.usage = combineUsage(ownUsage, nestedCalls.values(), o);
		};

		const exitCode = await new Promise<number | null>((resolve) => {
			const child = spawn(opts.invocation.command, args, {
				cwd: cwdRes.cwd,
				shell: false,
				detached: true,
				stdio: ["pipe", "pipe", "pipe"],
				env: {
					...childEnv(process.env, provenance.envPins),
					...(templateBacked ? { PI_SUBAGENT_DIR: path.resolve(agent.dir) } : {}),
					[PARENT_PID_ENV]: String(process.pid),
					[TAG_ENV]: tag,
					...(tempDir ? { [TEMP_DIR_ENV]: tempDir } : {}),
					...(nestingEnv !== undefined ? { [NESTING_ENV]: nestingEnv } : {}),
				},
			});

			let killBackstop: NodeJS.Timeout | null = null;
			const pid = child.pid;
			childPid = pid;
			if (pid) trackChild(pid, tag, tempDir ? path.join(tempDir, SESSIONS_FILE_NAME) : undefined);
			let settled = false;
			const done = (code: number | null) => {
				if (settled) return;
				settled = true;
				resolve(code);
			};

			const kill = () => {
				if (pid) void terminateGroup(pid, undefined, tag).catch(() => undefined);
				if (!killBackstop) {
					killBackstop = setTimeout(() => finalize(null), KILL_BACKSTOP_MS);
					killBackstop.unref?.();
				}
			};

			result.lastEventAt = Date.now();
			watchdog = new Watchdog(config.timeouts, (budget) => {
				timedOutBudget = budget;
				kill();
			});

			let batchTimer: NodeJS.Timeout | null = null;
			if (opts.batchDeadline) {
				const remaining = opts.batchDeadline - Date.now();
				batchTimer = setTimeout(
					() => {
						timedOutBudget = "batchAbsoluteMs";
						kill();
					},
					Math.max(0, remaining),
				);
				batchTimer.unref?.();
			}

			const onAbort = () => {
				aborted = true;
				kill();
			};
			if (opts.signal) {
				if (opts.signal.aborted) onAbort();
				else opts.signal.addEventListener("abort", onAbort, { once: true });
			}

			const displayBudget = Math.max(4096, config.retainedBytesPerTask);
			let displayBytes = 0;
			const pushDisplay = (item: DisplayItem) => {
				const size = item.type === "text" ? Buffer.byteLength(item.text, "utf8") : JSON.stringify(item).length;
				if (displayBytes + size > displayBudget) {
					compactDisplayItems();
					if (displayBytes + size > displayBudget) return;
				}
				displayBytes += size;
				result.displayItems.push(item);
			};
			const appendDisplayText = (delta: string) => {
				const size = Buffer.byteLength(delta, "utf8");
				if (displayBytes + size > displayBudget) {
					compactDisplayItems();
					if (displayBytes + size > displayBudget) return;
				}
				const last = result.displayItems[result.displayItems.length - 1];
				if (last?.type === "text") last.text += delta;
				else result.displayItems.push({ type: "text", text: delta });
				displayBytes += size;
			};

			function compactDisplayItems(): void {
				const items = result.displayItems;
				if (items.length === 0) return;
				const keep = items.slice(Math.ceil(items.length / 2));
				result.displayItems = [{ type: "text", text: "[earlier subagent output dropped: retained-output cap reached]" }, ...keep];
				displayBytes = result.displayItems.reduce(
					(n, it) => n + (it.type === "text" ? Buffer.byteLength(it.text, "utf8") : JSON.stringify(it).length),
					0,
				);
			}

			const appendRetained = (text: string) => {
				retained += text;
				if (Buffer.byteLength(retained, "utf8") > config.retainedBytesPerTask * 2) {

					const capped = capText(retained, config.retainedBytesPerTask, { trailingNotice: false, retained: true });
					retained = capped.text;
					result.retainedTruncated = true;
				}
			};

			const pendingParts: string[] = [];
			let pendingBytes = 0;
			let discardingLine = false;
			let droppedOversizeEvents = 0;
			const lineCap = Math.max(config.retainedBytesPerTask * 4, MIN_PARSE_LINE_BYTES);
			const noteOversize = () => {
				droppedOversizeEvents++;
				result.retainedTruncated = true;
				pushDisplay({ type: "text", text: `[subagent event dropped: line exceeded parse cap (${droppedOversizeEvents} dropped)]` });
				opts.onUpdate?.();
			};
			const appendPending = (piece: string) => {
				if (!piece || discardingLine) return;
				const size = Buffer.byteLength(piece, "utf8");
				if (pendingBytes + size > lineCap) {
					pendingParts.length = 0;
					pendingBytes = 0;
					discardingLine = true;
					noteOversize();
					return;
				}
				pendingParts.push(piece);
				pendingBytes += size;
			};
			const takePending = (): string => {
				const line = pendingParts.length === 1 ? pendingParts[0] : pendingParts.join("");
				pendingParts.length = 0;
				pendingBytes = 0;
				return line;
			};
			const feed = (text: string) => {
				let start = 0;
				let nl = text.indexOf("\n");
				while (nl !== -1) {
					appendPending(text.slice(start, nl));
					if (discardingLine) {
						discardingLine = false;
						pendingParts.length = 0;
						pendingBytes = 0;
					} else processLine(takePending());
					start = nl + 1;
					nl = text.indexOf("\n", start);
				}
				appendPending(text.slice(start));
			};
			const processLine = (line: string) => {
				const event = parseChildEvent(line);
				if (!event) return;
				watchdog?.noteEvent(event);
				result.lastEventAt = Date.now();

				if (event.type === "message_start") sawMessageStart = true;

				if (event.nested) {
					const [key, call] = nestedEntry(event.nested);
					nestedCalls.set(key, call);
					settleUsage({ phase: "running" });
				}

				if (event.type === "tool_execution_start") {
					pushDisplay({ type: "toolCall", name: event.toolName ?? "", args: event.args ?? {} });
					opts.onUpdate?.();
					return;
				}

				if (event.type === "message_update") {
					const ev = event.assistantMessageEvent;
					if (ev?.type === "text_delta" && typeof ev.delta === "string") {
						appendDisplayText(ev.delta);
						opts.onUpdate?.();
					}
					return;
				}

				if (event.type === "message_end" && event.message) {
					const msg = event.message;
					if (msg.role === "assistant") {
						ownUsage = addMessageUsage(ownUsage, msg.usage);
						settleUsage({ phase: "running" });
						if (!result.model && msg.model) result.model = msg.model;
						if (msg.errorMessage) result.error = msg.errorMessage;
						lastAssistantError = msg.stopReason === "error" || msg.errorMessage ? (msg.errorMessage ?? "model request failed (stopReason: error)") : null;
						let messageText = "";
						for (const part of msg.content ?? []) {
							if (part.type === "text" && typeof part.text === "string") messageText += part.text;
						}
						if (messageText) {
							if (Buffer.byteLength(messageText, "utf8") > config.retainedBytesPerTask * 2) {
								messageText = capText(messageText, config.retainedBytesPerTask, { trailingNotice: false, retained: true }).text;
								result.retainedTruncated = true;
							}
							appendRetained(retained ? `\n\n${messageText}` : messageText);
						}
					}
					opts.onUpdate?.();
				}
			};

			const outDecoder = new StringDecoder("utf8");
			const errDecoder = new StringDecoder("utf8");
			const onStdout = (data: Buffer | string) => {
				feed(typeof data === "string" ? data : outDecoder.write(data));
			};
			const onStderr = (data: Buffer | string) => {
				const text = typeof data === "string" ? data : errDecoder.write(data);
				result.stderr = tailSafe(result.stderr + text, STDERR_TAIL);
			};
			child.stdout?.on("data", onStdout);
			child.stderr?.on("data", onStderr);

			let finalized = false;
			let drainTimer: NodeJS.Timeout | null = null;
			const finalize = (code: number | null) => {
				if (finalized) return;
				finalized = true;
				if (drainTimer) clearTimeout(drainTimer);
				if (killBackstop) clearTimeout(killBackstop);
				feed(outDecoder.end());
				result.stderr = tailSafe(result.stderr + errDecoder.end(), STDERR_TAIL);
				const rest = discardingLine ? "" : takePending();
				discardingLine = false;
				pendingParts.length = 0;
				pendingBytes = 0;
				if (rest.trim()) processLine(rest);
				child.stdout?.destroy();
				child.stderr?.destroy();
				if (pid) untrackChild(pid);
				if (batchTimer) clearTimeout(batchTimer);
				opts.signal?.removeEventListener("abort", onAbort);
				done(code);
			};
			child.on("close", (code) => finalize(code));
			child.on("exit", (code) => {
				drainTimer = setTimeout(() => finalize(code), PIPE_DRAIN_MS);
				drainTimer.unref?.();
			});

			child.on("error", (err) => {
				if (finalized) return;
				finalized = true;
				spawnError = err.message;
				result.error = err.message;
				if (drainTimer) clearTimeout(drainTimer);
				if (killBackstop) clearTimeout(killBackstop);
				if (pid) void terminateGroup(pid, undefined, tag).catch(() => undefined);
				child.stdout?.off("data", onStdout);
				child.stderr?.off("data", onStderr);
				child.stdout?.destroy();
				child.stderr?.destroy();
				child.removeAllListeners("close");
				child.removeAllListeners("exit");
				if (pid) untrackChild(pid);
				if (batchTimer) clearTimeout(batchTimer);

				opts.signal?.removeEventListener("abort", onAbort);
				done(1);
			});

			child.stdin?.on("error", () => {

			});
			child.stdin?.end(wrapTask(request.task));
		});

		const finalText = finalTextOf(result.displayItems);
		const bodyText = retained.trim() ? retained : finalText;
		const capped = capText(bodyText, config.retainedBytesPerTask, { trailingNotice: false, retained: true });
		result.retainedText = capped.text;
		result.retainedTruncated = result.retainedTruncated || capped.truncated;

		let status: TaskStatus;
		if (timedOutBudget) status = `timeout:${timedOutBudget}`;
		else if (aborted) status = "aborted";
		else if (spawnError !== null) {
			status = "failed";
			result.error = `failed to spawn subagent process: ${spawnError}`;
		} else if (exitCode === 0 && lastAssistantError !== null) {
			status = "failed";
			result.error = lastAssistantError;
		} else if (exitCode === 0) status = "ok";
		else if (!sawMessageStart) status = "load-failure";
		else status = "failed";

		const ranToCompletion = status === "ok" || (status === "failed" && exitCode === 0 && spawnError === null);
		settleUsage({ phase: "ended", abnormal: !ranToCompletion });
		return finish(result, { status, exitCode, startedAt });
	} catch (e) {
		result.usage = markIncomplete(result.usage);
		return finish(result, { status: "failed", error: errorMessage(e), startedAt });
	} finally {

		watchdog?.stop();
		try {
			if (lease && childPid) await terminateGroup(childPid, undefined, childTag).catch(() => undefined);
		} finally {
			lease?.release();
			cleanupTemp(tempDir);
		}
	}
}

function finish(
	result: TaskResult,
	o: { status: TaskStatus; startedAt: number; exitCode?: number | null; error?: string },
): TaskResult {
	result.status = o.status;
	result.exitCode = o.exitCode ?? result.exitCode;
	if (o.error) result.error = o.error;
	result.elapsedMs = Date.now() - o.startedAt;
	result.running = false;
	return result;
}
