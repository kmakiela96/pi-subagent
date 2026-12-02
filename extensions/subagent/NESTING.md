# Nested subagents: an agent that dispatches its own subagents

This page is the user documentation for nested dispatch in the `subagent`
extension. It is self-contained: from it you can predict what a nested run may
and may not do. (The rest of the extension is described in `README.md`.)

## The idea

Normally only your top-level pi session dispatches subagents, and a subagent
cannot dispatch further. Nesting is **opt-in per agent**: an *orchestrator*
agent is given the `subagent` tool and a `depth`, and can then dispatch
*leaf* agents of its own (for example an orchestrator skill that fans out to
several reviewers).

The design rule is that **nesting never widens anything**. A nested child can
only be identical to or stricter than the agent that dispatches it, the whole
tree shares one cap on live sessions, one deadline and one usage total, and the
whole tree dies with its top-level parent. Agents that do not opt in behave
exactly as before.

Like the rest of the extension this is a guardrail against model mistakes, not
a sandbox.

## Opting in

An orchestrator agent needs both of these, and each requires the other:

```markdown
---
description: orchestrates two reviewers
tools: [subagent, read]
depth: 1
---
```

- `depth` in `AGENT.md` frontmatter: a non-negative integer. Absent means 0
  (cannot dispatch).
- `subagent` in `tools:`.

Violations quarantine the agent at session start (it is hidden from the tool
description and refused at dispatch). The exact reasons:

| Mistake | Text (shortened) |
|---|---|
| `subagent` without `depth` | `tool "subagent" (the dispatcher) requires depth above 0. Ways forward: set depth: 1, or remove "subagent" from tools` |
| `depth: 1` without `subagent` | `depth 1 requires the dispatcher tool "subagent" in tools. Ways forward: add "subagent" to tools, or remove depth` |
| `depth` above the limit | `depth 2 exceeds the supported maximum of 1 (nesting deeper than 1 level is not supported yet). Ways forward: lower depth to 1 or less, or remove it` |
| `depth: 1` while `maxDepth` is 0 | `depth 1 exceeds the supported maximum of 0 (maxDepth in the configuration). ...` |

`subagent` cannot be listed in `extensions:` either; use `depth` and `tools`.

### How deep can it go

- The ceiling is **1**: one level of nesting. Top-level session, then an
  orchestrator, then leaves. There is no third level.
- `maxDepth` in `~/.pi/agent/extensions/subagent.json` is 0 or 1 (default 1). It
  is global; it cannot be set per agent. `0` switches nesting off entirely.
- The depth an agent actually gets is **the lower of what it declares and what
  it receives**. The top-level session gives its children `maxDepth`; a
  dispatching child gives its own children one less. So a leaf dispatched by an
  orchestrator receives 0: even if its frontmatter says `depth: 1` and lists
  `subagent`, it simply runs without the `subagent` tool. It is not refused.
  It cannot dispatch, and a model that asks for that tool finds it absent.
- Scaffolding accepts `--depth` (command) and a `depth` field (the
  `scaffold_agent` tool). It applies the same rules and writes nothing on
  violation.

## Global caps on live sessions

Fan-out is bounded by one tree-wide cap, so a model cannot spawn an unbounded
number of `pi` processes.

| Key (global config) | Default | Meaning |
|---|---|---|
| `maxLiveSessions` | 8 | Most child pi sessions alive at once across the whole tree |
| `leafReserve` | 2 | Slots that only leaf sessions may use |

`maxLiveSessions` is an integer >= 1 and `leafReserve` an integer >= 0;
`maxLiveSessions` 1 forces `leafReserve` 0.

`leafReserve` must be **smaller** than `maxLiveSessions`. Otherwise the session
reports `leafReserve (2) must be smaller than maxLiveSessions (2), otherwise
dispatchers could never be granted a slot. Ways forward: lower leafReserve to 1
or less, or raise maxLiveSessions above 2` and nothing is dispatched.

How it works:

- Every child task session takes one slot before it is spawned: a
  *dispatcher* slot if the child will run with depth above 0, otherwise a
  *leaf* slot. The top-level pi session itself is not counted.
- Dispatchers may fill at most `maxLiveSessions - leafReserve` slots;
  leaves may use all of them. The reserve is what prevents deadlock: waiting
  orchestrators can never occupy every slot, so at least `leafReserve` leaves
  can always run and let them finish.
- A task that finds no free slot **waits** in a queue; it does not fail. Its
  timeouts (idle, tool, absolute) start only when it gets its slot. A batch
  with more tasks than slots simply runs in waves.
- A slot is released only when the child has exited, its pipes are drained
  and its process group is gone. If a dispatcher dies, its slot is released
  (a follow-up task then starts).
- The cap is separate from `maxConcurrency`, which still limits tasks per call.
- It applies only when some discovered agent has `depth` above 0 and
  `maxDepth` is above 0. A setup without orchestrators spawns no coordinator.
  The cap is fixed when the first nesting dispatch of a session starts;
  changing the values later needs a restart.

Example: with `maxLiveSessions` 3 and `leafReserve` 1, an orchestrator that
dispatches four leaves in one call runs the orchestrator and two leaves at
once (three sessions); the other leaves wait.

## The permission rule

A nested child must be **identical to or stricter than the agent that
dispatches it** in every one of these dimensions. Nothing is narrowed
silently: if any task in the dispatch fails, the **whole dispatch is refused
before anything starts**, and the message lists every violation.

| Dimension | What the child must satisfy |
|---|---|
| tools | A subset of the orchestrator's tools. (`subagent` itself is ignored: children of an orchestrator are leaves) |
| restricted writes | For each tool where the orchestrator blocks paths, the child blocks every one of those pattern strings. Compared literally: `./src/**` does not stand in for `src/**` |
| CLI tools | Same resolved binary (absolute path to an existing file). Each subcommand, flag (same type) and positional range must be within the orchestrator's; `--` only if it accepts it; limits (`timeoutMs`, `maxOutputBytes`, `killGraceMs`, `timeoutSlackMs`) no looser. A CLI tool the orchestrator holds without a CLI config, or the reverse, is refused |
| skills | A subset of the orchestrator's |
| extensions | A subset of the orchestrator's |
| model | The model the child will actually run with (task override, else the agent's, else the session's) must equal the orchestrator's |
| trust | Inherited. An untrusted run cannot start project agents at the nested level either, and nested dispatchers never prompt |
| cwd containment | The top-level root is inherited. A task `cwd` must stay inside it; a nested level has no `cwdAllowlist` |

The profile is checked before the dispatch and re-checked immediately before
each spawn, so editing a tool or CLI config in between refuses that child.
An agent whose restrictions cannot be read or compared is refused too. (The
child process loads its own configuration afterwards; that small window is not
closed.)

### Reading a refusal

The first line is
`subagent: refusing the whole dispatch before spawning anything; N privilege violation(s) (a nested dispatch may never exceed the agent that dispatches it):`
followed by one line per violation, each naming the agent and the dimension.
Examples of the lines:

```
agent "p1-l25-tools": dimension tools: "grep" is not held by the dispatching agent; a nested child may only hold tools its dispatcher holds. Ways forward: remove "grep" from the child's tools
agent "w": dimension restricted writes: tool "write" must also block "src/**", which the dispatching agent blocks (blocked sets are compared string for string; an equivalent pattern written differently does not count). Ways forward: add that exact pattern to the child's blockedPaths
agent "c": dimension CLI tools: tool "fxcli" subcommand "run" allows positionals 0-5, wider than the dispatching agent's 0-2
agent "m": dimension model: the child would use "other/model" but the dispatching agent uses "main/model"; a nested child must use the same model (no per-task override unless it equals the dispatching agent's)
agent "s": dimension skills: "p1-sk25b" is not in the dispatching agent's skills; a nested child may only use skills its dispatcher has
```

Ways forward are always the same: make the child stricter (drop the tool,
skill or extension; add the blocked pattern; narrow the CLI grammar; pin the
same model), or give the orchestrator the capability and accept that it now
holds it. To avoid the model rule entirely, give the orchestrator and its
leaves the same `model:`.

## Escape hatches stay out of orchestrators

An agent with depth above 0 may not hold a tool that could start a session
outside the budget and permission rules, or a tool that cannot be shown not to:

- `bash`, `powershell`, `codemode`, `tool_search` (universal escape hatches):
  refused with `tool "bash" is an escape hatch (...) and an agent with depth
  above 0 may not hold one ... Ways forward: remove "bash" from tools, or set
  depth to 0`.
- A tool the extension cannot classify (an unknown extension tool) is refused:
  `tool "x" is unknown, so it cannot be shown to lack an escape hatch ... Ways
  forward: remove "x" from tools, list it in knownExtensionTools, or set depth
  to 0`. Listing an extension's tools in `knownExtensionTools` (see `README.md`)
  classifies them, and then they are allowed.
- Allowed: `read`, `write`, `grep`, `find`, `ls`, tools you configure through a
  template (`write` with `blockedPaths`), and **CLI tools** (no shell, closed
  grammar). Any tool with a `tools/<tool>.config.json` template config or a
  `tools/<tool>.cli.json` is exempt from the escape-hatch check. `edit`
  and `ck_index` are not refused by the depth rule, but the conflict rule in
  `README.md` still applies to them.

The same check runs at session start (quarantine), at dispatch (refusal) and at
scaffold time (nothing written). A leaf with `bash` dispatched by an
orchestrator without `bash` is refused by the tools row of the permission rule.

## Timeouts

- The parent's deadline wins. The deadline given to an orchestrator is the
  earliest of the dispatching batch's deadline, spawn time plus the
  orchestrator's `toolAbsoluteMs`, and spawn time plus its own
  `batchAbsoluteMs`, minus a margin (the smaller of 5 s and a tenth of the
  time left). Its own batches are capped by it.
- A task still waiting for a slot when that deadline arrives is refused
  (`timeout:batchAbsoluteMs`, "not started: ... while the task was still
  waiting for a live-session slot"), never carried past it.
- An orchestrator that is silent while its leaves work would hit its idle
  limit. It therefore sends a small heartbeat every quarter of its
  `toolIdleMs`, and at least every 15 s (the gap is capped at 15 s). The heartbeat resets only the idle
  timers, never absolute ones, so it cannot extend a run.
- Because of that, the orchestrator's effective `toolIdleMs` (built-in default 600000,
  overridden by global timeouts, then `agents.<name>`) must be at least
  **2000 ms**; below it, its dispatch is refused
  with `toolIdleMs is N, below the 2000 ms minimum for an agent that
  dispatches ... Raise toolIdleMs for this agent or set its depth to 0`. Leaves
  and non-opt-in agents have no such minimum.
- CLI tool limits of an agent that dispatches must stay below its
  `toolIdleMs` (see `CLI_TOOLS.md`).

## Cleanup

If the top-level pi dies for any reason (`SIGINT`, `SIGTERM`, `SIGHUP`, or
`SIGKILL`), the whole tree goes with it: orchestrator, leaves, and any CLI
program they started. Each child session watches its immediate parent, so the
chain unwinds even when the top level cannot run any cleanup. If an
orchestrator alone is killed, its leaves are reaped (each leaf's guard notices
its parent is gone), the leaves' own temp directories are removed, and the
orchestrator's slot is freed. The budget coordinator's directory
(`pi-sb-<ownerpid>-XXXXXX` in $TMPDIR, or /tmp when that path would be too long
for a socket) belongs to the top-level session and stays in use. The owner
removes it on normal shutdown. If the owner dies without cleanup (e.g.
SIGKILL), one of its direct children removes it, only after confirming the
owner pid is gone, the pid in the directory name matches, and the directory is
owned by the same user with mode 0700. No other process removes it.

## Usage and cost

- Each task shows **one cumulative figure**: the child's own turns, tokens and
  cost plus those of everything it dispatched. A parent sees only its **direct**
  children's figures (already including their descendants); the top level sees
  one summed figure per task, not a breakdown.
- An orchestrator passes its running total with each heartbeat, so the parent
  keeps the last value seen. If the orchestrator dies, the parent keeps the
  last heartbeat value, so at most the usage accrued in one heartbeat interval
  (min(15 s, toolIdleMs/4)) is lost, and the figure is flagged incomplete.
- If a child ends abnormally (killed, timed out, crashed, aborted) the figure is
  flagged incomplete, shown as `(incomplete: a child ended abnormally, so this
  undercounts)`. An undecodable or missing figure from a nested call also
  marks the total incomplete.

## Worked example

Orchestrator `~/.pi/agent/agents/triage/AGENT.md`:

```markdown
---
description: splits a review across the reviewer agent and merges the findings
model: anthropic/claude-haiku-4-5
tools: [subagent, read, grep]
depth: 1
---
For each file the user names, dispatch the `reviewer` agent once (use agentScope
"user", all tasks in one subagent call). Then reply with the findings merged
into one list.
```

Leaf `~/.pi/agent/agents/reviewer/AGENT.md`:

```markdown
---
description: reviews one file and reports findings
model: anthropic/claude-haiku-4-5
tools: [read, grep]
---
You are a code reviewer. Report findings, do not change files.
```

Why this works: `triage` has `depth: 1` and the `subagent` tool and no escape
hatch; `reviewer` holds a subset of its tools, no restricted writes, no CLI
tools, the same model, no skills or extensions, so the permission rule is
satisfied. Dispatch `triage` from the top-level session; its `reviewer` tasks
queue behind the default cap of 8 live sessions. The orchestrator's usage
includes its reviewers.

The same pair is refused if `reviewer` lists `bash` (not in `triage`'s tools),
or a different `model:`.

Scaffold the orchestrator with `/scaffold-agent triage --description "..."
--tools subagent,read,grep --depth 1`.

## Known limits

- One nesting level only (`maxDepth` ceiling 1). Deeper nesting would need a
  per-level reserve to stay deadlock free.
- An orchestrator's local skills (in its own `skills/` directory) are not
  compared in the skills dimension; only named skills are.
- A nested level has no `cwdAllowlist`; tasks must stay inside the inherited
  root.
- A child process loads its own tool configuration from disk after the check;
  that small window is not closed.
- The coordinator trusts the slot kind a session claims within its own tree;
  this relies on orchestrators not holding escape hatches.
- POSIX only, like the rest of the extension.
