# CLI tools: run a specific program without a shell

This page is the user documentation for the `cli` template of the `subagent`
extension. It is self-contained: everything needed to give an agent a CLI tool
is here. (The rest of the extension is described in `README.md`.)

## The idea

An agent normally runs programs through `bash`. A shell is far more than the
agent needs to run, say, `jira issue view PROJ-1`, and a restricted agent that
holds `bash` is not restricted. The `cli` template gives an agent **one
dedicated tool per command-line program instead of a shell**:

- one tool per CLI, named after its config file (`jira`, `websearch`, ...);
- the model passes an `args` array of strings, never a command string;
- the program is a **pinned absolute path** chosen by you, never looked up on
  `PATH`;
- the arguments are checked against a **closed grammar** you declare
  (allowed subcommands, flags and positional counts). Anything not declared is
  refused and nothing is spawned;
- there is **no shell anywhere**: the validated array is passed to the program
  verbatim as argv. Nothing is joined, split, quoted, globbed or expanded, so
  `;`, `|`, `$(...)`, backticks, globs and `VAR=value` are plain text;
- the tool exists **only inside the child of an agent that lists it**. The
  parent, other agents and the `subagent` tool description never see it, so it
  adds nothing to anyone else's context.

This is a guardrail against model mistakes, **not a sandbox** (see
"What this is not").

## Where the config lives

One JSON file per CLI, in the agent's own `tools/` folder next to `AGENT.md`:

```
<agents-dir>/<agent-name>/
  AGENT.md
  tools/
    jira.cli.json          # registers the tool `jira`
    websearch.cli.json     # registers the tool `websearch`
```

`<agents-dir>` is `~/.pi/agent/agents` (user scope) or `<project>/.pi/agents`
(project scope). The tool name is the file stem, so `jira.cli.json` makes the
tool `jira`. The suffix is `.cli.json`, not `.config.json`: `*.config.json`
files configure the built-in tool templates (such as the restricted `write`),
and `*.cli.json` files are never read as those. An agent may have both kinds.
The `tools/` folder accepts only these two kinds of file; any other file in it
makes the agent invalid.

The tool name must be listed in the agent's `tools:` in `AGENT.md`. A
`*.cli.json` whose name is not listed is an error, not an ignored file.

Tool-name rules: lowercase, starting with a letter, then letters, digits, `_`
or `-`, at most 64 characters; not a pi built-in (`read`, `bash`, `edit`,
`write`, `grep`, `find`, `ls`, ...), not a template name (`write`, `cli`), not
`subagent` or `scaffold_agent`, and not a tool listed in your
`knownExtensionTools` (compared case-insensitively).

The `cli` template itself is not an override template: you cannot write a
`cli.config.json`, and `cli` is not a tool name.

## Config reference

Strict: unknown keys are errors at every level (the error names the file, the
field, what was expected and what was found, and suggests the closest known key
for a typo). Example:

```json
{
  "binary": "/opt/homebrew/bin/jira",
  "description": "Read Jira issues.",
  "timeoutMs": 60000,
  "maxOutputBytes": 65536,
  "killGraceMs": 5000,
  "timeoutSlackMs": 5000,
  "subcommands": {
    "issue view": {
      "flags": { "--plain": "boolean", "--comments": "value" },
      "positionals": { "min": 1, "max": 1 }
    },
    "issue list": {
      "flags": { "--plain": "boolean", "-q": "value" },
      "positionals": { "min": 0, "max": 0 }
    }
  }
}
```

Top-level fields:

| Field | Required | Meaning |
|---|---|---|
| `binary` | yes | Absolute path of the program. See "The binary". |
| `description` | no | Free text added to the tool description the model sees. Counts toward the 2,000-character prompt bound. |
| `subcommands` | yes | Map of subcommand path to its grammar. At least one entry. |
| `timeoutMs` | no | Wall-clock limit of one call. |
| `maxOutputBytes` | no | Cap on combined stdout+stderr returned. |
| `killGraceMs` | no | Time between the polite kill (`SIGTERM`) and the forced kill (`SIGKILL`) after a timeout. |
| `timeoutSlackMs` | no | Fixed slack used only by the timeout margin rule below. |

Limit fields are optional integers. Defaults and bounds (a value outside the
range is **refused, never clamped**):

| Field | Default | Allowed range | Overridable per CLI |
|---|---|---|---|
| `timeoutMs` | 60,000 (60 s) | 1 to 300,000 (300 s, hard ceiling) | yes |
| `maxOutputBytes` | 65,536 (64 KiB) | 1 to 1,048,576 (1 MiB, hard ceiling) | yes |
| `killGraceMs` | 5,000 (5 s) | 1,000 to 30,000 | yes |
| `timeoutSlackMs` | 5,000 (5 s) | 1,000 to 60,000 | yes |
| hard ceilings (300 s, 1 MiB) | | | **no** |
| interpreter/shell denylist | | | **no** |

The per-CLI file is the only place these are overridden. Nothing about CLI
tools goes into `~/.pi/agent/extensions/subagent.json`, and there is no
separate limits file.

Each entry of `subcommands` is keyed by a space-separated path of plain tokens
(letters, digits, `_`, `.`, `-`), at most **3 tokens** deep (`"issue view"`,
`"pr"`, `"repo branch list"`). The key `""` means "the bare binary with no
subcommand" and is allowed only if you declare it. Wildcards, globs and regex
characters in a key are rejected. An empty `subcommands` map is rejected
(that would be an unbounded grammar).

Each subcommand object (all keys optional, no other keys allowed):

| Key | Meaning |
|---|---|
| `flags` | Map of exact flag name (`--plain`, `-q`) to its type: `"boolean"` (no value) or `"value"` (takes a value). Names must be plain (`-x` or `--name`). |
| `positionals` | `{ "min": N, "max": M }`, integers 0 to 32, `min <= max`. Omitted means no positionals (0 to 0). |
| `endOfOptions` | `true` allows a bare `--` and treats everything after it as positionals. Default: not allowed. |

Generated prompt text (the tool description, prompt snippet and guidelines,
built from your grammar and listing every allowed subcommand path) must be at
most **2,000 characters** per tool. A longer one is a validation error, never a
silent truncation: shorten the `description` or declare fewer subcommands.

## Grammar semantics

The model calls the tool with `args`, an array of strings (at most 100 entries,
each at most 4,096 bytes, no NUL characters). The check runs before anything is
spawned:

1. **Subcommand.** The longest declared subcommand path that is a prefix of
   `args` is selected. If none matches, the call is rejected (the empty path
   `""` counts only if declared).
2. **Flags.** Every later token beginning with `-` must exactly equal a flag
   declared for that subcommand. No abbreviations, no combined short flags
   (`-ab`), no case folding.
3. **`=value`.** `--flag=value` is a single token, so it is not subject to the
   dash-leading-value rule of step 4 (`--flag=-x` is fine). It is accepted only for a flag declared `"value"`,
   and only when the name before the `=` matches exactly. `=value` on a
   boolean flag is rejected. `--flag=value` reaches the program verbatim as one
   token, and many CLIs (and all short flags such as `-n`) do not accept the `=`
   form, so declare short flags as taking the next token and pass them that way.
4. **Values.** A `"value"` flag consumes the next token as its value. A value
   that begins with `-` is rejected (it could be another flag), and a missing
   value is rejected.
5. **Positionals.** Every other token is a positional, counted against `min`
   and `max` (too few or too many is rejected).
6. **`--`.** A bare `--` is rejected unless the subcommand declares
   `"endOfOptions": true`; after it, all tokens are positionals.
7. **Limits.** More than 100 tokens, a token over 4,096 bytes, a NUL
   character, or a non-string element is rejected.

A rejection names the first offending token and what was allowed, for example
`argument "--force" rejected: unknown flag for "issue view"; allowed: flags --comments, --plain`.
Unknown subcommands and flags are rejected, never passed through. The grammar
is an allowlist that denies by default.

## The binary

`binary` must be:

- an **absolute path** (`PATH` is never consulted, at validation or at call
  time);
- an existing **regular file**, **executable** by the user running pi;
- **not a shell or general-purpose interpreter**. The check is on the
  *realpath* basename (symlinks are resolved first, so a symlink named
  `harmless` that points at `/bin/sh` is refused): lowercased, a trailing
  `.exe` removed, a trailing version suffix (digits, dots, dashes) removed,
  and compared with the fixed denylist: `sh`, `bash`, `zsh`, `dash`, `fish`,
  `ksh`, `csh`, `tcsh`, `env`, `python*`, `node`, `nodejs`, `busybox`, `bun`,
  `deno`, `ruby`, `perl`, `php`, `lua`, `tclsh`, `expect`, `wish`,
  `osascript`, `powershell`, `pwsh`, `cmd` (so `python3.12`, `bash-5` and
  `lua5.4` match too).

The denylist is fixed in the extension and cannot be overridden from any
config. It is a backstop; the grammar is the guarantee. What the allowed
subcommands can do is your responsibility: do not declare a subcommand such as
`exec`/`run`, or a flag such as `--config`, `--plugin`, `--editor` or
`--output <file>`, unless you accept what it lets the program do. Scaffolding
warns on flags of that kind (the allowlist still decides). The realpath is
resolved once when the child starts and that file is what runs; a swap
between the check and the spawn is an accepted residual.

The check sees only the realpath basename, so it does not catch: a copy or
hard link of a shell under another name; a wrapper script (a `#!/bin/sh`
script named `jira`); or an interpreter that is not on the list. A pinned shell
script runs `/bin/sh`. The denylist protects against the model, not against a
malicious agent author. You are responsible for pinning real CLI binaries.

## Running, limits and markers

- The program runs with no shell, in the task's working directory, stdin closed,
  no terminal, in its own process group.
- **No streaming.** The tool returns only the final result when the program
  ends.
- The result is the combined stdout and stderr, followed by marker lines, each
  on its own line:
  - `[output truncated at N bytes]`: output went beyond `maxOutputBytes`
    (N is the effective cap); it is cut on a UTF-8 boundary and the program's
    process group is killed once the cap is reached.
  - `[timeout after N ms]`: the call exceeded `timeoutMs` (N is the effective
    timeout). The whole process group gets `SIGTERM`, then `SIGKILL` after
    `killGraceMs`; the partial output is returned.
  - `[exit code: C, signal: S]`: always present. `C` is the exit code, or
    `none` when the program was killed by a signal; `S` is the signal name
    (for example `SIGKILL`) or `none`.
  If both truncation and timeout happen, the truncation marker comes first.
  A program that exits on its own is never marked as timed out.
- A rejected call returns an error and spawns nothing.

### Timeout margin against `toolIdleMs`

The parent watchdog kills a child whose single tool call is silent for
`toolIdleMs` (default 10 minutes). The value is `timeouts.toolIdleMs` (global)
or `agents.<name>.timeouts.toolIdleMs` in `~/.pi/agent/extensions/subagent.json`;
a top-level `toolIdleMs` key is rejected:

```json
{ "timeouts": { "toolIdleMs": 120000 }, "agents": { "recon": { "timeouts": { "toolIdleMs": 300000 } } } }
```
 The CLI call must always end first, so
the rule is: **`timeoutMs + killGraceMs + timeoutSlackMs` (effective values,
overrides or defaults) must be strictly less than the agent's effective
`toolIdleMs`.** A config that breaks it is refused at scaffold time, quarantined
at session start and refused at dispatch (the error shows the sum).

With the defaults that is 60 s + 5 s + 5 s = 70 s. **If you set `toolIdleMs`
below about 70 s, you must lower the CLI timeouts** (or raise `toolIdleMs`).
Only the parent enforces this rule, because `toolIdleMs` lives in the parent's
config; the child enforces only the fixed field ranges, including the 300 s
cap. A config edited after a dispatch started is therefore bounded only by that
cap and the parent watchdog.

## The `exec` rule

Running a program is the capability `exec`; its escape hatches are exactly
`bash`, `powershell`, `codemode` and `tool_search` (the last two can call any
tool). A valid CLI tool is **not** itself a hatch and does not conflict with a
restricted `write`, but:

- **A CLI tool cannot be combined with `bash`, `powershell`, `codemode` or
  `tool_search`.** The agent is invalid; the error names both tools. A CLI tool
  exists so that a shell is unnecessary.
- A CLI tool next to a tool the extension cannot classify (not a built-in, not
  template-backed, not in `knownExtensionTools`) is invalid too, because an
  unknown extension tool might run programs. Names match exactly: `Bash` or
  ` bash` counts as unclassified, as does a tool named `cli`.
- A CLI tool alone, or with a restricted `write` and no hatch, is valid.

This is the third of the three sanctioned ways to resolve a shell conflict
(a command-parsing "restricted bash" is deliberately never provided):

1. **Omit `bash`** (and the other hatches). The default. Read-only agents need
   no template at all.
2. **Enforce in the OS, not in JS**: an OS sandbox around `bash`. Not shipped.
3. **Give the agent the CLI, not a shell**: one `cli` tool per program, as on
   this page.

The rule is enforced at all three points: scaffold (refuses, writes nothing),
session start (the agent is left out of the `subagent` tool description and the
problem is reported once, naming the file and the offence) and dispatch
(refused before anything is spawned, fresh binary check included, so a binary
that was deleted or replaced by a shell after session start fails closed). In
the child, the runtime validates again and aborts (exit 1, status
`load-failure`) rather than running without the tool or with an invalid one.

## Agent bodies and skills must use the dedicated tool

An agent that holds a CLI tool has no shell. Its `AGENT.md` body and any skill
it uses must tell it to call the **dedicated tool by name** (`Use the jira tool
with args ["issue","view","PROJ-1"]`), never "run `jira ...` in bash": a
skill that says to shell out simply fails, and the structural exec rule cannot
see inside a skill. Scaffolding warns when a listed skill has the same name as
a CLI tool, since that skill probably tells the agent to shell out.

## Scaffolding

Two entry points, one implementation, byte-identical files (each is
`JSON.stringify(config, null, 2)` plus a newline). Both run every validation
(schema, binary, grammar bounds, tool-name rules, limit ranges, the timeout
margin and the exec rule) before writing anything, refuse on any failure and
leave nothing behind. An existing agent is not overwritten without `force`.

**Model: the `scaffold_agent` tool.** CLI configs go in `templateConfigs`,
keyed by tool name; the key must also be in `tools`. A key naming a template
(`write`) is an override config; any other key is a CLI config.

```json
{
  "name": "recon",
  "scope": "user",
  "description": "Reads Jira issues",
  "tools": ["read", "jira"],
  "templateConfigs": {
    "jira": {
      "binary": "/opt/homebrew/bin/jira",
      "subcommands": {
        "issue view": { "flags": { "--plain": "boolean" }, "positionals": { "min": 1, "max": 1 } }
      }
    }
  },
  "systemPrompt": "Use the jira tool to read issues."
}
```

**Human: `/scaffold-agent --cli-json`.** The same `templateConfigs` object as
inline JSON in one flag:

```
/scaffold-agent recon --description 'Reads Jira issues' --tools read,jira \
  --cli-json '{"jira":{"binary":"/opt/homebrew/bin/jira","subcommands":{"issue view":{"flags":{"--plain":"boolean"},"positionals":{"min":1,"max":1}}}}}' \
  --prompt 'Use the jira tool to read issues.'
```

`--block-write` together with a `write` key in `--cli-json` is refused. In
project scope the command needs a trusted project (or asks), and the
model-callable tool always asks the user to confirm.

## Worked example: a Jira reader

`~/.pi/agent/agents/jira-reader/AGENT.md`:

```markdown
---
description: reads Jira issues and summarises them
tools: [read, jira]
---

You summarise Jira issues. To read an issue, call the `jira` tool with an args
array, for example args ["issue", "view", "PROJ-123", "--plain"]. To search,
call it with ["issue", "list", "-q", "assignee = currentUser()"]. You have no
shell; the jira tool is the only way to run jira. Report findings, do not
change anything.
```

`~/.pi/agent/agents/jira-reader/tools/jira.cli.json`:

```json
{
  "binary": "/opt/homebrew/bin/jira",
  "description": "Read-only access to Jira issues.",
  "timeoutMs": 30000,
  "maxOutputBytes": 131072,
  "subcommands": {
    "issue view": {
      "flags": { "--plain": "boolean", "--comments": "value" },
      "positionals": { "min": 1, "max": 1 }
    },
    "issue list": {
      "flags": { "--plain": "boolean", "-q": "value", "--limit": "value" },
      "positionals": { "min": 0, "max": 0 }
    }
  }
}
```

Dispatch it as usual (`subagent({ agent: "jira-reader", task: "Summarise PROJ-123" })`).
What the docs predict:

- `["issue","view","PROJ-123"]` runs; `["issue","view","PROJ-123","--comments=5"]`
  runs (`=value` on a value flag); `["issue","view","PROJ-123","--comments","-5"]`
  is rejected (dash-leading value).
- `["issue","create","x"]`, `["issue","view","--force","PROJ-1"]`,
  `["issue","view","A","B"]` (two positionals), `["issue","view","--","A"]`
  (no `endOfOptions`) and `["/usr/bin/touch","x"]` are all rejected and nothing
  runs. `["issue","view","PROJ-1; rm -rf ~"]` is accepted as one literal
  positional; the program just receives that text as an argument.
- Adding `bash` to `tools:`, or pointing `binary` at `/bin/sh` or at a symlink
  to it, makes the agent invalid and it is left out of the `subagent`
  description at session start.
- With 30,000 + 5,000 + 5,000 = 40,000 ms, the agent needs an effective
  `toolIdleMs` above 40 s.

## Guardrail: do not give a CLI agent unrestricted `write` or `edit`

The CLI config lives in the agent's own directory and is re-read at every
dispatch. An agent that can write to its own `tools/*.cli.json` (or `AGENT.md`)
can widen its own grammar for the next dispatch. So an agent holding a CLI tool
**should not hold unrestricted `write` or `edit`**. Preferably give it neither.
If it needs `write`, restrict it with the `write` template and block its own
agent directory with `blockedPaths`, for example
`tools/write.config.json` containing `{"blockedPaths": [".pi/agents/recon/**"]}`
for a project agent (patterns are relative to the task's working directory).
`edit` has no template and cannot be restricted, so leave it out. The conflict
rule does not do this for you: a CLI tool next to `edit` is accepted.

## What this is not

This is a guardrail against model mistakes, **not a sandbox**.

- The CLI program is started with the **process environment unchanged**:
  whatever your environment holds (including provider credentials and `PI_*`
  variables) is visible to it. There is no credential handling, no environment
  configuration, and nothing is redacted from its output. A CLI that echoes
  secrets will leak them to the model. Never put credentials in the config
  file (agent directories may be git-tracked).
- The `binary` denylist matches the realpath basename only: a copied or
  hard-linked shell under another name, a `#!/bin/sh` wrapper script named like
  a real CLI, and unlisted interpreters get through, and a pinned shell script
  runs `/bin/sh`. It guards against the model, not a malicious agent author;
  pin real CLI binaries.
- What an *allowed* subcommand can do is up to the program. The grammar only
  limits which arguments reach it.
- If the child dies, the parent reaps the program and its descendants. A
  finished or timed-out call reaps its own process group and the descendants
  found under it. A program that calls `setsid` a second time can still
  escape (accepted residual).
- Grammar shape warning: a `""` subcommand with `positionals.max >= 1` lets the
  program receive its own subcommands as positionals (e.g. `git push`).
- Grammar shape warning: a program that expands `@file` arguments or reads
  files named by positionals can read arbitrary files.
- The `binary` check has a small check-to-spawn window (accepted).

For real isolation use a container or OS sandbox.
