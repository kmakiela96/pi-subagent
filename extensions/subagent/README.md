# subagent

Delegate work to isolated child `pi` processes ("subagents") with their own
model, system prompt, and explicitly chosen tools and skills.

**Scope:** dispatch, tool-restriction templates, provenance/cross-list, CLI tools:
bounded and contained dispatch, per-agent tool restrictions via templates,
fail-closed validation, scaffolding, cross-list validation of extension tools,
provenance reporting, and dedicated per-program CLI tools without a shell. See
"Tool templates", "CLI tools" and "Extensions and cross-list validation" below.

**Platform:** POSIX only. Stalled children are reaped by process group, which
Windows does not support; on Windows the extension refuses to dispatch and says
so at startup rather than shipping a termination path that silently fails.

**Verified against pi 1.6.1.** Running a different version raises a startup
notice, not a refusal.

## Install

```bash
pi install /path/to/this/repo          # or symlink extensions/subagent into
                                       # ~/.pi/agent/extensions/
pi -e ./extensions/subagent/index.ts   # quick test
```

## Defining an agent

Recommended: **gitignore project agent directories**. Agent data is local
configuration, not shared repo content.

One directory per agent. **The directory name is the agent's name, always** —
this is deliberately the opposite of pi's rule for skills, because the same key
resolves an agent's per-tool configuration and copying a directory to fork an
agent must work without editing its contents. A `name:` in frontmatter that
disagrees is ignored and reported.

```
~/.pi/agent/agents/<agent-name>/     # user scope (default)
  AGENT.md
  skills/<skill-dir>/SKILL.md        # agent-local skills, always available
  tools/<tool>.config.json           # template overrides (see below)
  tools/<tool>.cli.json              # CLI tools (see CLI_TOOLS.md)
.pi/agents/<agent-name>/             # project scope (searched first, trust-gated)
```

`AGENT.md`:

```markdown
---
description: reviews code and reports findings   # required
model: anthropic/claude-haiku-4-5                # optional; else the caller's model
tools: [read, ls, grep, find]                    # or: tools: read, ls, grep, find
skills: [ck]                                     # names, resolved to paths
extensions: [ck-pi-extension, pi-fff]            # names, re-added explicitly
contextFiles: false                              # default; see below
depth: 0                                         # optional; 0/absent: cannot dispatch; 1: needs the subagent tool, no shell-like tool
---

You are a code reviewer. Report findings, do not change files.
```

`tools:`, `skills:` and `extensions:` accept both the comma-separated-string and
the list spelling. Anything not named is unreachable: the child is spawned with
`--no-builtin-tools`, `--no-extensions`, `--no-skills`, and an explicit
allowlist — or `--no-tools` when the list is empty.

## Dispatching

```jsonc
subagent({ tasks: [{ agent: "reviewer", task: "Review src/parser.ts" }] })
subagent({ agent: "reviewer", task: "..." })          // normalized to a one-element list
subagent({ tasks: [...] })                           // default agentScope "both": project first, then user
subagent({ tasks: [...], agentScope: "user" })        // ignore project-local agents
```

The call blocks until the whole batch finishes and returns one section per
task, each opening with a stable header:

```
### task 1/2 | agent: reviewer | status: ok | elapsed: 12.4s | truncated: no | usage: 3 turns ↑12k ↓1.2k $0.0041
```

`status` is exactly one of `ok`, `failed`, `timeout:<budget>`, `aborted`, or
`load-failure` — the last kept separate because it is the only one meaning a
configured restriction was never in force.

## Tool templates

A template is shared code that replaces a built-in tool with a restricted
version; each agent supplies only config. Shipped template: `write`
(`blockedPaths`: relative globs the agent may not write). An agent opts in by
listing the tool in `tools:` and adding a config file named after it:

```
~/.pi/agent/agents/<agent-name>/tools/write.config.json
{ "blockedPaths": ["src/**", "package.json"] }
```

**Conflict rule.** A restricted tool is only restricted if no other listed tool
can do the same thing. The escape hatches are `bash`, `powershell`, `edit`,
`ck_index`, `codemode` and `tool_search`; if an agent lists a restricted tool
together with any of them it is invalid. An extension tool that is not
classified in `knownExtensionTools` fails closed when a restriction exists: it
is treated as a hatch. Without a restriction an unclassified tool is only a
diagnostic. There are three sanctioned resolutions when an agent needs to run
programs or reach a hatch's capability:

1. **Omit `bash`** (and the other hatches). The default.
2. **An OS sandbox** (not shipped). For a tool that has a template you may
   instead restrict that tool too. `bash` and `edit` have no template, so they
   can only be removed; a command-parsing `bash` restriction is deliberately
   never provided.
3. **Give the agent a CLI tool instead of a shell** (the `cli` template, next
   section).

The `unrecognized key` error in a template config suggests the closest known
key (for example `blockedPath` → `did you mean "blockedPaths"?`).

**Quarantine.** An invalid agent (conflict, bad or missing config, missing
template) is withheld from the `subagent` tool description, reported at session
start, and refused at dispatch until fixed. Other agents are unaffected.

**Per-task model override.** A task may set `model` for that task only
(`{ agent, task, model }`; the single-task form accepts `model` too). It wins
over the agent's `model:`.

**Scaffolding.** The model can call the `scaffold_agent` tool; a human can run:

```
/scaffold-agent [name] [--scope user|project] [--description "text"] [--model id]
  [--tools a,b] [--skills a,b] [--extensions a,b]
  [--block-write 'glob1,glob2'] [--cli-json '{"<tool>": {...}}']
  [--prompt "text"] [--force]
```

Both refuse conflicting requests (including the cross-list errors below) and write nothing; an existing agent is not
overwritten without `--force` (`force: true` for the tool; when a UI is available the tool still asks before overwriting). In project scope the
command needs a trusted project or user approval, and the model-callable tool
always asks the user to confirm (refused when there is no UI). The tool takes restrictions as
`templateConfigs`, e.g. `{"write": {"blockedPaths": ["src/**"]}}`; the same
object, keyed by tool name, carries CLI configs (see "CLI tools"), which the
command takes as inline JSON in `--cli-json`.

## CLI tools

The `cli` template gives an agent one dedicated tool per command-line program
instead of a shell: a pinned absolute-path binary, an `args` array only, a
closed grammar of allowed subcommands, flags and positional counts, no shell
anywhere. The tool exists only in the child of an agent that lists it, never in
the parent or in other agents. Config is one file per CLI,
`<agent>/tools/<tool>.cli.json`, next to `AGENT.md`.

Summary of the rules (the full reference, with every field, default and bound,
the grammar semantics, the interpreter denylist, the markers and a worked
example, is in **[CLI_TOOLS.md](./CLI_TOOLS.md)**):

- **`exec` rule.** A CLI tool cannot be combined with `bash`, `powershell`,
  `codemode` or `tool_search`, nor with a tool the extension cannot classify.
  A CLI tool alone, or with a restricted `write`, is valid. This is the third
  sanctioned resolution of the conflict rule above.
- **Limits.** Per-CLI optional `timeoutMs` (default 60 s, at most 300 s),
  `maxOutputBytes` (default 64 KiB, at most 1 MiB), `killGraceMs` (default 5 s,
  1 to 30 s), `timeoutSlackMs` (default 5 s, 1 to 60 s). Out of range is refused,
  never clamped. The hard ceilings and the interpreter/shell denylist cannot be
  overridden.
- **Timeout margin.** `timeoutMs + killGraceMs + timeoutSlackMs` must be
  strictly less than the agent's effective `toolIdleMs` (`timeouts.toolIdleMs`,
  or `agents.<name>.timeouts.toolIdleMs`, in the extension config file). If it
  is below about 70 s, lower the CLI timeouts.
- **Environment.** The program inherits the process environment unchanged. There
  is no credential handling: a CLI that echoes secrets leaks them. This is a
  guardrail, **not a sandbox**.
- **Denylist residuals.** The binary denylist matches the realpath basename
  only: a copy or hard link of a shell under another name, a wrapper script (a
  `#!/bin/sh` script named `jira`) and unlisted interpreters get through, and a
  pinned shell script runs `/bin/sh`. It protects against the model, not a
  malicious agent author; pin real CLI binaries yourself.
- **Agent bodies and skills** must point at the dedicated tool by name; there is
  no shell to fall back on.
- **Guardrail.** An agent holding a CLI tool should not hold unrestricted
  `write` or `edit`: it could widen its own grammar for the next dispatch. Give
  it neither, or restrict `write` and put the agent's own directory in
  `blockedPaths`.

## Extensions and cross-list validation

`extensions:` entries are resolved by the same resolver pi uses. A
`knownExtensionTools` key is compared to `extensions:` entries **exactly as
written** (case-sensitive, trimmed), with no resolution step, so the key must be
the spelling you use in `extensions:`. For the fff package the spelling that
resolves is `npm:@ff-labs/pi-fff` (`pi-fff` and `@ff-labs/pi-fff` do not).
Recommended entries:

```json
{
  "knownExtensionTools": {
    "ck-pi-extension": ["ck_semantic", "ck_hybrid", "ck_index"],
    "npm:@ff-labs/pi-fff": ["grep", "find", "multi_grep"]
  }
}
```

`multi_grep` is only registered by fff when `PI_FFF_MULTIGREP=1`; the child
never has that variable, so it is never present in a subagent.

The check runs from frontmatter alone, at session start, dispatch and scaffold:

- **Hard error** (agent quarantined, dispatch refused, scaffold writes nothing):
  a tool provided by a known extension that is not in the agent's `extensions:`
  list (`"ck_semantic" is provided by extension "ck-pi-extension", which is not
  in this agent's extensions: list`), and a template-backed tool that a listed
  extension also provides (the child would fail at load).
- **Diagnostic** (reported once at session start, agent stays listed and
  dispatchable): a tool that is not a built-in, template or known-extension
  tool, when no restriction exists. With a restriction the conflict rule
  rejects it instead.
- **Shadowing:** a built-in name (`grep`, `find`) provided by a listed
  extension is allowed and recorded as shadowed.

Each task's `details.results[i]` records `toolProvenance` (tool → `builtin`,
`template`, `cli`, `extension:<key>`, `extension:<key> (pinned)`,
`shadowed-builtin:<key>`, `unattributed`, or `indeterminate`) and `envPins`.
The model-visible text is unchanged. `indeterminate` means the extension
shadows a built-in or is unknown and there is no environment pin for it, so
which implementation ran cannot be stated without guessing. Listing an
extension that has no `knownExtensionTools` entry and no pin is intentional
cause for every built-in and unattributed tool of that agent to be reported as
`indeterminate`, because the extension may shadow any of them. Explanations are
in `provenanceNotes` and shown in the expanded view. A package identity is read
only from the extension's own root (its directory, or the package directory for
`npm:` entries); an unparseable `package.json` there is also `indeterminate`.

**Environment pinning.** For fff, `PI_FFF_MODE` is set to `override` in the
child whenever fff is listed, never inherited from the parent, and removed when
fff is not listed. Under `override` fff registers its own `grep` and `find`.

## Configuration

`~/.pi/agent/extensions/subagent.json` (all keys optional; a missing file is
normal and yields the defaults, an existing but invalid file is a hard error):

```json
{
  "timeouts": {
    "idleMs": 180000,
    "toolIdleMs": 600000,
    "toolAbsoluteMs": 1800000,
    "batchAbsoluteMs": 7200000
  },
  "outputCapBytes": 51200,
  "retainedBytesPerTask": 8388608,
  "maxConcurrency": 4,
  "maxTasks": 8,
  "maxDepth": 1,
  "maxLiveSessions": 8,
  "leafReserve": 2,
  "cwdAllowlist": [],
  "knownExtensionTools": { "npm:@ff-labs/pi-fff": ["grep", "find", "multi_grep"] },
  "agents": { "qa-engineer": { "timeouts": { "toolAbsoluteMs": 300000 } } }
}
```

- Resolution order: built-in default → this file → `agents.<name>`.
- An agent that lists the `subagent` tool without a `depth` above 0 is refused (quarantined).
- `maxDepth` (0 or 1, default 1) is global only, not overridable per agent: an agent whose `depth` exceeds it is quarantined. Nested dispatch is described in [NESTING.md](NESTING.md).
- `maxLiveSessions` (integer ≥ 1, default 8) caps the pi sessions live at once across the whole nested tree; `leafReserve` (integer ≥ 0, default 2) keeps that many of them for leaf sessions so waiting dispatchers cannot starve progress. `leafReserve` must be smaller than `maxLiveSessions`, otherwise the configuration is rejected. Both are global only, fixed once at the top level, and distinct from the per-call `maxConcurrency`. They apply only when some agent has `depth` above 0 (and `maxDepth` is above 0); then tasks wait for a slot instead of failing, and their timeouts start only once they run. Engagement is decided per dispatch from the agents discovered at that moment, while the coordinator is sized once, at its first start in the process: a later change of these values is ignored until the session restarts. An agent with `depth` above 0 that shows up in a later dispatch turns the cap on from then on; sessions started earlier are not counted. A slot is released only once the child has exited, its pipes are drained and its process group is gone.
- `knownExtensionTools` maps an `extensions:` entry (exactly as written in
  `AGENT.md`) to the tool names it provides; see the previous section. It has no
  built-in default.
- Unknown keys are hard errors that name the key and, when one is close,
  suggest it (`timeout` → `did you mean "timeouts"?`). Record maps
  (`knownExtensionTools`, `agents`) accept any key.
- CLI tool limits are **not** configured here; they live in each CLI's own
  `<tool>.cli.json` (see CLI_TOOLS.md). `toolIdleMs` here is what their timeout
  margin is checked against.
- The project-local `.pi/subagent.json` is not read in v1. If it returns it may
  only narrow: `cwdAllowlist` stays global-only, numeric knobs clamp downward,
  and clamps are reported.
- `cwdAllowlist` entries must be absolute, glob-free, `..`-free, and are
  resolved through symlinks. An entry resolving to a filesystem root, to your
  home directory, or to any ancestor of it is rejected: that is indistinguishable from turning
  containment off, which must be stated explicitly rather than expressed by
  accident.

### Budgets

| Budget | Default | Applies | Catches |
|---|---|---|---|
| `idleMs` | 3 min | no tool call in flight | quota stalls, retry loops, dead stream |
| `toolIdleMs` | 10 min | between a tool call's start and end | wedged commands |
| `toolAbsoluteMs` | 30 min | wall clock of one tool call | `tail -f`, watch-mode runners |
| `batchAbsoluteMs` | 2 h | wall clock of the whole dispatch | the per-task budgets composing |

There is **no turn or step limit**: an agent doing many fast steps is doing its
job, so only silence is treated as failure. Tool budgets are tracked per
individual call, and the idle budget is suspended only while at least one call
is in flight — one long-running call must not mask another's stall.

## Containment, and what it is not

A task's `cwd` is resolved through symlinks and must lie inside the parent's
**containment root**: the parent's git repository root when inside one,
otherwise the parent's own working directory (a worktree is its own root). Only
`cwdAllowlist` widens this.

This bounds the child's **discovery surface** — which `AGENTS.md`, which
`.agents/skills/`, which project settings it sees at startup. It is **not a
sandbox and not a filesystem control**: a child holding `bash` can `cd`
anywhere immediately after spawn. Tool restrictions here, including CLI tools,
are guardrails against model mistakes, not a security boundary.

## Context files

`contextFiles` defaults to **false**, so ambient `AGENTS.md` / `CLAUDE.md`
discovery is suppressed. The failure modes are asymmetric: a missing set of
conventions costs an agent some repo rules it can be told directly, while an
unwanted one silently injects a foreign repository's instructions into the
child's system prompt.

Set `contextFiles: true` for an agent that genuinely works inside the parent's
repository. It is honoured **only inside the containment root**: when a task's
`cwd` was admitted by `cwdAllowlist` instead, suppression is forced and the
result records that it was forced — opting in means "this project's rules", not
"whatever rules exist wherever I am sent".

Note this also suppresses your own *global* conventions, so rules an agent must
always follow belong in its own prompt body.

## Trust

- Lookup searches the project's `.pi/agents` first, then `~/.pi/agent/agents`
  (default `agentScope: "both"`; `"user"` / `"project"` narrow it). A user agent shadowed by a
  project agent is listed with a shadowed annotation when the project agent isn't listable.
- **Worktree fallback.** The nearest `.pi/agents` walking up from the cwd wins. If there is
  none and the cwd is in a linked git worktree, the main worktree's `.pi/agents` is used
  instead — only when the worktree's `.git` link and the main repository's
  `worktrees/<name>/gitdir` point back at each other (a forged link yields no fallback).
  Agents found this way run under the trust of the current worktree cwd, not of the main
  worktree. Project-scope scaffolding never writes to the main worktree: it writes to the
  current worktree's `.pi/agents`.
- Running a project agent in a project that is not affirmatively trusted (an explicit
  trust-store `true`, or `-a`; pi's implicit "no trust-requiring files" trust does not
  count) requires an interactive confirmation; a non-interactive run refuses instead of prompting.
  Set `"confirmProjectAgents": false` in `~/.pi/agent/extensions/subagent.json` to skip the
  interactive prompt (default `true`); a one-line warning notice naming the agents and their
  directory is shown instead. It is user-level only, so a repository cannot switch it
  off, and the non-interactive refusal is unaffected.
- Skills are resolved through the loader pi itself uses (so `~/.agents/skills/`,
  package skills and the `settings.json` `skills` array all work), and
  project-scoped results are dropped unless trust is affirmatively granted —
  explicit `--skill` paths would otherwise bypass the discovery-time trust gate.
- An unresolvable skill or extension name is a hard dispatch failure, never a
  silent omission.
- This extension is not resolvable through an agent's `extensions:` list:
  recursive dispatch is rejected by name.

## Environment

The child environment is constructed explicitly, not inherited wholesale:
`PI_SESSION_FILE` and `PI_SESSION_ID` are scrubbed (they point at the parent's
transcript on disk, which no tool restriction stops a read-only child from
reading), `PI_SUBAGENT_DIR` is set to the agent directory when the agent has
template-backed or CLI tools and unset otherwise, and provider credentials are
inherited deliberately. Variables that change which tools an extension
registers are pinned by the resolver (`PI_FFF_MODE=override` when fff is
listed) and deleted otherwise; they are never copied from the parent.

A CLI tool's program, in turn, gets the child pi's environment unchanged (see
CLI_TOOLS.md).

`PI_SUBAGENT_PI_BIN` overrides how the child `pi` is located. Resolution happens
once at load and an unresolvable invocation is reported as a startup diagnostic
naming what was tried — never left to fail mid-dispatch.

## Harness behaviours this depends on

Measured against pi 0.85.1: the task-delivery channel (piped stdin) performs no
`@file` expansion and no option parsing, environment values are readable at
extension load time, suppression flags still honour explicit paths (including
an *ancestor* `AGENTS.md`), an explicit `--tools` re-admits a built-in that
`--no-builtin-tools` would remove, a skill in `~/.agents/skills/` resolves by
name, and a terminated child's whole process group is reaped. For CLI tools
(measured on pi 1.5.0, SPEC Appendix H): a new tool name is governed by the
`--tools` allowlist, and its description reaches only the tool entry.

## Nested dispatch never escalates privilege

When an agent with `depth` above 0 dispatches its own children, every restriction a child carries must be identical to or stricter than the dispatching agent's, otherwise the whole dispatch is refused before anything starts (the message names the agent, the dimension and the offending value). Nothing is narrowed silently. The top-level session is unaffected.

- Tools: the child's tools must be a subset of the dispatcher's (the dispatcher tool itself is ignored: children of a nested dispatcher are leaves and never get it).
- Restricted writes: where the dispatcher blocks paths for a tool, the child must block every one of those strings (literal comparison; `./src/**` does not stand in for `src/**`).
- CLI tools: same resolved binary (both must be absolute paths to existing files; a bare, relative or unresolvable binary is refused); each subcommand path, flag (with the same type) and positional range must be within the dispatcher's, `--` only if the dispatcher accepts it, and no limit (`timeoutMs`, `maxOutputBytes`, `killGraceMs`, `timeoutSlackMs`) looser.
- Project trust: inherited. An untrusted dispatcher cannot run project agents; nested dispatchers never prompt.
- cwd containment: the top-level root is inherited; a nested dispatcher has no `cwdAllowlist`, and its children must run inside the root. If the dispatcher was admitted through an allowlist, its children get no context files and no project code.
- Timeouts: the parent's deadline wins. The deadline passed to a dispatching child is the earliest of the dispatcher's batch deadline, spawn time plus the child's `toolAbsoluteMs` (the parent's limit on the child's in-flight `subagent` call) and spawn time plus the child's own `batchAbsoluteMs`, minus a margin (the smaller of 5 s and a tenth of the time left). A nested dispatcher's batch deadline is also capped by it, and tasks still queued for a slot when it arrives are refused (`timeout:batchAbsoluteMs`, "not started: … while the task was still waiting for a live-session slot"), never carried past it. A dispatching child sends a small fixed heartbeat (every quarter of its `toolIdleMs`, at most 15 s) so waiting for slots or quiet children is not mistaken for idleness; it resets only idle timers, never absolute ones. An agent with `depth` above 0 therefore needs `toolIdleMs` of at least 2000 ms, otherwise its dispatch is refused.
- Skills and extensions: subsets of the dispatcher's.
- Model: the model the child will actually run with (task override, then the agent's, then the session's) must equal the dispatcher's; if nothing declares one and the session's differs, the dispatch is refused.
- A child or profile that cannot be compared is refused. The checked profile is re-read and re-checked immediately before each spawn; a tool or CLI JSON change after the check refuses that child. (The child process still loads its own configuration from disk afterwards; that window is not closed.)

