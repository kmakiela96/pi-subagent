# pi-subagents

A [pi](https://github.com/earendil-works/pi-coding-agent) extension that
delegates tasks to **subagents**: isolated child `pi` processes, each with its
own model, system prompt, and an explicit allowlist of tools, skills and
extensions. Anything not named is unreachable.


## The idea

The usual way to keep an agent in line is to check its work afterwards: read
the transcript, diff the files, and confirm it didn't run a command or touch a
path it shouldn't have. That review has to be repeated on every run, and it
only catches problems after they happen.

This project moves that effort up front, the way a compiler checks a program
once instead of on every run. You define each subagent once, with exactly the
tools, skills, extensions and limits its job needs. The definition is checked
when it is created and again at every session start and dispatch:

- an agent that pairs a restricted `write` with `bash` (which could route
  around the restriction) is rejected;
- a broken or unknown config key is rejected;
- a tool whose extension is missing is rejected.

An invalid agent never runs. A valid one runs in a child process where
anything it was not given does not exist: no shell if it has no `bash`, no
writes to blocked paths, and a CLI tool that only accepts the subcommands you
declared.

So instead of checking after each task what an agent did, you get agents that
are built so they can't take the actions you ruled out. You check the
definition once, then dispatch the agent as often as you like. These are
guardrails against model mistakes, not a security sandbox (see
[Important limits](#important-limits)).

## Features

- **Isolated children.** Each task runs as `pi --no-builtin-tools --no-extensions --no-skills`
  with an explicit `--tools` allowlist, a scrubbed environment, and ambient
  `AGENTS.md` discovery off by default.
- **Parallel batches.** Several tasks per call, run concurrently
  (`maxConcurrency`, `maxTasks`), with one result section per task and a
  stable status: `ok`, `failed`, `timeout:<budget>`, `aborted`, `load-failure`.
- **Restricted tools (templates).** For example, a `write` that cannot touch
  `blockedPaths`. The **conflict rule** rejects any agent that pairs a
  restriction with an escape hatch (`bash`, `edit`, `ck_index`, ...).
- **CLI tools without a shell.** One dedicated tool per program: a pinned
  binary, an `args` array, and a closed grammar of subcommands, flags and
  positionals.
- **Fail closed.** Invalid agents are quarantined (hidden from the tool
  description, reported at startup, refused at dispatch), and unknown config
  keys are errors with "did you mean" hints.
- **Cross-list validation and provenance.** Extension-provided tools must have
  their extension listed. Each result records which implementation backed each
  tool.
- **Stall watchdogs, no step limit.** Idle, per-tool-call and whole-batch
  budgets apply. The whole process group of a stalled or orphaned child is
  reaped, including when the parent dies.
- **Trust and containment.** Project agents need an affirmatively trusted
  project, and a task `cwd` must stay inside the parent's repo root.
- **Opt-in nesting.** An agent with `depth: 1` and the `subagent` tool can
  dispatch leaf agents of its own (one level). A nested child must be identical
  to or stricter than its dispatcher (tools, blocked writes, CLI grammar,
  skills, extensions, model, trust, containment) or the whole dispatch is
  refused. A tree-wide cap (`maxLiveSessions`, `leafReserve`) bounds live
  sessions, and the whole tree dies with the top-level parent. See
  [NESTING.md](extensions/subagent/NESTING.md).
- **Scaffolding.** The `scaffold_agent` tool and the `/scaffold-agent` command
  write identical agent definitions and refuse conflicting ones.

Platform: POSIX only (macOS and Linux). On Windows the extension refuses to
dispatch. Verified against pi 1.8.0. Other versions get a startup notice, not
a refusal.

## Install

Requires Node ≥ 22.18 and pi.

```sh
pi install /path/to/pi-subagents        # or symlink extensions/subagent into ~/.pi/agent/extensions/
pi -e ./extensions/subagent/index.ts    # one-off try-out
```

## Quick start

Create `~/.pi/agent/agents/reviewer/AGENT.md`. The directory name is the agent
name.

```markdown
---
description: reviews code and reports findings
model: anthropic/claude-haiku-4-5
tools: [read, grep, find, ls]
---
You are a code reviewer. Report findings, do not change files.
```

Then ask pi to "use the reviewer subagent on src/parser.ts", or scaffold an
agent:

```
/scaffold-agent writer --description "writes docs" --tools read,write --block-write 'src/**'
```

Project agents live in `<project>/.pi/agents/<name>/` and are searched before
user agents. Keep those directories gitignored.

## Documentation

| Doc | Contents |
|---|---|
| [extensions/subagent/README.md](extensions/subagent/README.md) | Full user guide: agent format, dispatching, templates, conflict rule, scaffolding, extensions and cross-listing, configuration (`~/.pi/agent/extensions/subagent.json`), budgets, containment, context files, trust, environment |
| [extensions/subagent/CLI_TOOLS.md](extensions/subagent/CLI_TOOLS.md) | CLI tools reference: `<tool>.cli.json` fields, grammar, limits, denylist, markers, worked example |
| [extensions/subagent/NESTING.md](extensions/subagent/NESTING.md) | Nested subagents: opting in with `depth`, global caps, the permission rule, escape-hatch restriction, timeouts, cleanup, usage roll-up, worked example |
| [tests/README.md](tests/README.md) | Test suite layout, fixtures, how to run |
| [AGENTS.md](AGENTS.md) | Compatibility procedure: unit tests, typecheck, manual checks against real pi, version bumps |

## Development

```sh
npm install
npm run test:unit    # fast: unit + integration, no real pi or model
npm test             # full suite; spawns real `pi -p`, needs model credentials
npm run typecheck    # tsc --noEmit for extensions and for tests (two programs)
```

Run `npm test` and `npm run typecheck` after changing `extensions/**/*.ts` or
`tests/**/*.ts`.
After a fresh install, run `node tests/support/setup-unit-test-deps.ts` once
before the `test:*` scripts. Inside a subagent, unset the `PI_SUBAGENT_*`
variables first. Otherwise the extension refuses to register and the tests
fail. See [AGENTS.md](AGENTS.md) for the manual checks against real pi and the
version bump procedure.

## Important limits

These are guardrails against model mistakes, **not a sandbox**.

- `cwd` containment bounds only what the child discovers at startup.
- A CLI program inherits the environment, so a CLI that echoes secrets leaks
  them.
- The shell denylist matches binary basenames only.

Use an OS sandbox when you need a real security boundary.

## License

[GPL-3.0-or-later](LICENSE). Copyright (C) 2026 Konstanty Makiela.
