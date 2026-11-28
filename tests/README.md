# Subagent extension — test suite

Tests for `extensions/subagent/`, covering P0, P1, P2 and P3. The later manual checks 11-16 (default agent scope, trust gate, skills, containment, watchdogs, truncation) and the CLI-tool system checks are exercised by the manual checks in the repo's `AGENTS.md`, in addition to the unit and integration tests below. Most tests import modules from `extensions/subagent/` directly; the rest drive the real `pi` binary. Assertions target behaviour the spec requires, not incidental implementation detail.

## Layout

| Folder | Kind | Needs |
|---|---|---|
| `unit/` | Pure module tests: import a source file, call it in-process. No `pi` process, no model, no network. Fast. | Node ≥ 22.18 (default type stripping of erasable TypeScript; no flags), pi package symlinks (see below), `git` for a few path tests |
| `integration/` | Drive the real extension modules (`index.ts`, `dispatch.ts`, `run/spawn.ts`, …) end to end, with child spawns going to `fixtures/fake-pi.mjs` instead of real `pi`. No model credentials. | as `unit/` |
| `live/` | Spawn the real `pi` binary. Some tests only start a session and read diagnostics (no model call); tests named `live:` or listed under "Live-model tests" need a working model and skip without credentials. | `pi` on `$PATH` (verified 1.6.1), `git`, `bash`, model credentials for the live-model tests |
| `lifecycle/` | Process lifecycle: real processes, signals, process groups, parent death, descendant reaping, pipe holders. No model. | POSIX, `bash`, `perl` or `python3` (for `getsid` on macOS) |
| `support/` | Shared helpers, not tests (see below). | |
| `fixtures/` | `fake-pi.mjs`, `bug8_probe.mjs`, `templates/` test templates. | |

Files are numbered; the same number in several folders means one topic split by kind (e.g. `unit/21_runtime`, `live/21_runtime`).

## Running

```sh
npm test               # everything: unit, integration, lifecycle, live
npm run test:unit      # unit + integration: the fast loop, no real pi, no model
npm run test:lifecycle # lifecycle only
npm run test:live      # live only (real pi)
npm run typecheck      # tsc --noEmit; tests strip types without checking them
```

`pretest` (`node tests/support/setup-unit-test-deps.mjs`) runs only for `npm test`, not for the `test:*` scripts. After a fresh install, or after `node_modules` was reinstalled, run it once by hand before any `test:*` script:

```sh
node tests/support/setup-unit-test-deps.mjs
```

It symlinks the packages the pi runtime normally injects into an extension (`@earendil-works/pi-coding-agent`, `pi-ai`, `pi-tui`, `typebox`) from the globally installed `pi` into a local, gitignored `node_modules/`. Without it, importing `dispatch.ts` fails with `Cannot find package '@earendil-works/pi-coding-agent'`.

Expected result of `npm test`: 0 failures, 1 skip (§6c empty-PATH in `live/08`), more skips without model credentials.

When tests run inside a subagent, the `PI_SUBAGENT_*` variables are set and make the extension refuse to register, so nested runs fail spuriously. Unset them:

```sh
env -u PI_SUBAGENT_PARENT_PID -u PI_SUBAGENT_TEMP_DIR -u PI_SUBAGENT_TAG -u PI_SUBAGENT_DIR npm test
```

## File map

### unit/

| File | Covers |
|---|---|
| `unit/09_output_cap_and_concurrency_stop.test.mjs` | `BUG_REPORT_PHASE_0.md` Bugs 5, 6: output cap includes markers (§1e), concurrency stop and skipped tasks (§1b) |
| `unit/16_escape_hatch_table.test.mjs` | §3b escape-hatch table: all built-ins classified, universal hatches, `ck_*` rules, unclassified tools |
| `unit/17_conflict_rule.test.mjs` | §3b conflict rule: runs G and H2, template exemption, `ck_index`, ordering; [P3] CLI tool + `exec` hatch, `Bash`/` bash` variants, a tool named `cli`, bad `cliTools` entries, unclassified, write restriction (row P3 (g)) |
| `unit/18_builtin_drift.test.mjs` | §3b / §6b built-in name drift guard |
| `unit/19_template_validation.test.mjs` | §3a/§3c template resolution and config validation, name safety, symlinks, contract |
| `unit/20_restricted_write.test.mjs` | §3a restricted `write` template: blocked paths, traversal, symlinks, case, `~`, `@`, URLs, drift vs pi's `resolveToCwd` |
| `unit/21_runtime.test.mjs` | §3c subagent runtime: fail-closed load (Appendix B test 3), `findUnconfirmed`, `findUnlistedActive` |
| `unit/27_scaffold.test.mjs` | §4 scaffolding routine: refusals, scopes, force/rollback |
| `unit/30_has_credentials.test.mjs` | test support: `hasCredentials()` skip rule |
| `unit/31_child_event_parser.test.mjs` | §1e child event-stream parser tolerance |
| `unit/32_watchdog.test.mjs` | §1a `Watchdog`: idle, per-call `toolIdleMs`, `toolAbsoluteMs`, fire-once, reset, `stop()`, no step limit, POSIX-only guard |
| `unit/33_tree.test.mjs` | §1a process-tree logic on synthetic tables: nesting, tagged orphans, sessions, own-process exclusion, cycles, pid reuse |
| `unit/34_paths.test.mjs` | §1c/§3a `shared/paths.ts`: `isWithin`, `realpath` (`..`, symlink escape, nonexistent), `normalizePath`, `globToRegExp` `**`, `containmentRoot` |
| `unit/35_invocation_argv.test.mjs` | §5b `childEnv` scrub, §1f/§5a `wrapTask`, §5 `buildExtensionArgs` order, §6c `looksLikePi` |
| `unit/36_containment.test.mjs` | §1c `resolveCwd` containment (`..`, symlink escape, wrong-case allowlist entry), `findBlockingPattern` traversal and symlinks |
| `unit/37_config_allowlist.test.mjs` | §1b `cwdAllowlist` entry validation (relative, glob, `..`, missing, root, home) |
| `unit/38_concurrency.test.mjs` | §1b `mapWithConcurrency`: input-order results, per-item error isolation |
| `unit/40_parent_guard_shared_state.test.mjs` | `parent-guard.ts` loaded twice shares one spawn-tracking set |
| `unit/42_terminate_async.test.mjs` | `terminateGroup` with an async snapshot: no event-loop blocking, resolves once the root is gone |
| `unit/43_config_bounds.test.mjs` | §1b config key typo suggestions and bounds |
| `unit/44_output_cap_utf8.test.mjs` | §1e `capText` never exceeds the cap or splits a multi-byte sequence (seeded property) |
| `unit/46_suggest.test.mjs` | `shared/suggest.ts` Levenshtein and "did you mean" rules |
| `unit/47_cross_list.test.mjs` | §2b cross-list attribution rules (template, CLI tool, shadowed built-in, extension, unattributed) |
| `unit/49_provenance_env.test.mjs` | §5b `childEnv` pins (fff mode) and scrubs, provenance |
| `unit/50_version_notice.test.mjs` | §6a verified-version mismatch notice |
| `unit/53_validation_dedup.test.mjs` | unattributed-tool diagnostics emitted once, not duplicated |
| `unit/54_cli_config.test.mjs` | §3d/§3e CLI config model: strict schema, unbounded-grammar rejection, limit bounds and margin, binary checks, tool-name rules, bounded prompt contribution |
| `unit/55_cli_matcher.test.mjs` | §3e [P3] row (b): the pure argv matcher: longest subcommand path, exact flags, `=value` rule, dash-leading values, `--`/`endOfOptions`, positional bounds, token limits, shell-metacharacter tokens kept literal or rejected |
| `unit/56_cli_fixtures.test.mjs` | CLI fixture binaries from `support/cli-fixtures.mjs` (argv recorder, sleeper, flooder, grandchild, setsid detacher, ignore-SIGTERM, exit-code, self-signal, partial-output, shell/interpreter symlinks, crash-time cleanup) and the CLI config/agent writers |

### integration/ (fake-pi)

| File | Covers |
|---|---|
| `integration/09_dispatch_runtime_limits.test.mjs` | Bugs 1, 2, 3, 4, 7: retained-bytes bound, per-agent concurrency, project-controlled extension rejection, UTF-8 chunk split, abort-listener leak |
| `integration/12_self_guard.test.mjs` | §5 the dispatcher never loads itself into a child (names, symlinks, hard links, packages) |
| `integration/22_dispatch_validation.test.mjs` | §3b/§3c dispatch-time validation (runs G, H2, `ck_index`, Appendix B test 4) |
| `integration/23_quarantine.test.mjs` | §3b session-start quarantine and re-registered description |
| `integration/24_load_failure_report.test.mjs` | §3c load-failure vs failed vs ok classification (a)–(d) |
| `integration/25_runtime_spawn.test.mjs` | §3c/§5 child argv: runtime `-e`, `PI_SUBAGENT_DIR`, `--tools`, fail-closed |
| `integration/26_model_override.test.mjs` | per-task model override |
| `integration/28_scaffold_entrypoints.test.mjs` | §4 `/scaffold-agent` command and tool entry points |
| `integration/29_p1_exit_criteria.test.mjs` | P1 exit criterion: run H2 shape quarantined and refused |
| `integration/39_task_isolation.test.mjs` | one failing task does not take down siblings; config added after validation still loads the runtime; unreadable `tools/` refuses the spawn |
| `integration/41_stage_a1.test.mjs` | exit 0 with a provider error on the last message is `failed`, not `ok` |
| `integration/42_agent_dir_throws.test.mjs` | extension loads and refuses dispatch cleanly when `getAgentDir` throws |
| `integration/45_stdout_line_buffer.test.mjs` | child stdout line buffering: several events per chunk, split events, final event without newline |
| `integration/48_cross_list_dispatch.test.mjs` | §2b cross-list quarantine and dispatch refusal, nothing spawned |
| `integration/54_bug_hunt_fixes.test.mjs` | retained-buffer head+tail retention, header truncation flag and related bug-hunt fixes |
| `integration/55_default_scope.test.mjs` | §2 default `agentScope` "both": project first, user fallback, project overrides same name |
| `integration/56_cli_wiring.test.mjs` | §3c/§3e/§4 [P3] CLI configs wired into discovery, session-start quarantine, dispatch refusal and the child loader: each broken-config class, CLI-only agent accepted, strays still rejected, `cli` kept off the override path, unchanged `subagent` description (rows (c), (d), (e) margin) |
| `integration/58_cli_execution.test.mjs` | §3e [P3] rows (a)/(e)/(f): CLI execution through the shared template with the fixtures: literal argv and cwd, no spawn on matcher rejection, timeout/ignore-SIGTERM escalation, output cap and UTF-8 boundary, backpressure, exit code/signal line, marker order, grandchild and setsid-detacher reaping through the call's own pid tree, concurrent calls and a tag-sharing outsider surviving another call's exit/timeout/cap cleanup (snapshot tags injected so it runs on macOS), AbortSignal, cap+timeout together, exit during grace, no spurious timeout marker, post-timeout wall-time bound including a hanging snapshot, empty/binary output, bad cwd and spawn failure leaving nothing tracked |
| `integration/59_cli_linux_reap.test.mjs` | Runs the 58 suite inside a `node:24-slim` Docker container (real `/proc` environ tags); skipped without docker or the image, or on Linux |
| `integration/57_cli_registration.test.mjs` | §3e/Appendix G/H [P3] the child runtime registers one tool per CLI config through the shared `cli` template (args-only schema with `maxItems`/`maxLength`, bounded prompt contribution), throws at load on each broken-config class, extends the session-start ownership check to CLI tools (exit 1 on any mismatch), the registered tool rejects a bad argv before any spawn and its description carries the execution text, and structural assertions that the parent never imports the template nor registers a CLI tool |
| `integration/60_cli_scaffold.test.mjs` | [P3] scaffolding CLI configs through the tool and the command: byte-identical files, refusals that write nothing, typo'd template key hint, advisory flag warnings, never-clobber and project approval (row (h)) |
| `integration/61_cli_attribution.test.mjs` | [P3] a CLI tool is attributed as its own kind (`cli`) in session-start diagnostics, scaffold warnings and dispatch provenance, never as unattributed or a template override |

### live/ (real pi)

| File | Covers |
|---|---|
| `live/01_config.test.mjs` | §1b global config: defaults, closed schema, `cwdAllowlist` checks |
| `live/02_agent_discovery.test.mjs` | §2, §2a, §2c discovery, identity, diagnostics |
| `live/07_prerequisite_measurements.test.mjs` | §6b P0 rows and Appendix D against raw `pi`, without this extension |
| `live/08_invocation_env.test.mjs` | §6c pi binary resolution (one test skipped by design) |
| `live/14_registry_enumeration.test.mjs` | Appendix E, drift guard (live model) |
| `live/15_tool_redescribe.test.mjs` | Appendix F, drift guard (live model) |
| `live/18_builtin_drift.test.mjs` | §3b no drift diagnostic on real pi |
| `live/20_restricted_write.test.mjs` | §3a restricted write end to end (live model) |
| `live/21_runtime.test.mjs` | §3c runtime, Appendix B tests 3 and 4, run D inverted (live model) |
| `live/24_load_failure_report.test.mjs` | §3c (e) unconfirmable restriction aborts (live model) |
| `live/25_runtime_spawn.test.mjs` | §3c/§5 restricted agent end to end (live model) |
| `live/29_p1_exit_criteria.test.mjs` | §6b runs C and D (live model) |
| `live/51_fff_pin.test.mjs` | §5b/Appendix I fff pin: with the pin `grep` comes from fff despite a hostile parent mode; counter-case without a pin (skips if fff is absent) |
| `live/52_p3_registration.test.mjs` | Appendix H re-assertions on the installed pi: allowlist governs new tool names, description/snippet/guidelines placement, placeholder present, registry source/scope/path, duplicate-name conflict, no built-in collision (skips without credentials) |
| `live/54_cli_execution.test.mjs` | Real pi child with a CLI-only agent calls the tool once; argvrec records the exact argv (skips without credentials) |
| `live/53_cli_registration.test.mjs` | Real pi child loads the runtime with a CLI config: tool owned by the runtime, active and advertised (description in the tool entry, guidelines in the system prompt), absent in a sibling run without it; a broken config aborts with exit 1 before any model message. Does not execute the tool. Skips without credentials |
| `live/55_cli_system.test.mjs` | P3 system level: row (c) parent and sibling payloads carry no CLI tool or description; row (d) in the real child for six broken-config classes (exit 1, no `message_start`); a real model uses the tool while its attempts at a second program are refused (positive control: attempt and refusal visible, one invocation recorded). Skips without credentials |

### lifecycle/

| File | Covers |
|---|---|
| `lifecycle/09_terminate_group.test.mjs` | Bug 8: `terminateGroup` SIGKILL escalation with an otherwise empty event loop |
| `lifecycle/10_parent_death.test.mjs` | §1a Bug A: parent INT/TERM/KILL reaps child groups and temp dirs, host SIGINT handler respected |
| `lifecycle/11_descendant_reap.test.mjs` | §1a Bug B: TERM-ignoring and daemonized descendants reaped |
| `lifecycle/13_pipe_holder.test.mjs` | §1a Bug C: detached descendant holding stdout does not hang the dispatch |
| `lifecycle/14_cli_parent_death.test.mjs` | Parent INT/TERM/HUP/KILL during a long CLI call, stand-in child: no child, CLI program or grandchild left |
| `lifecycle/15_cli_timeout_group.test.mjs` | A CLI call killed by its own timeout leaves no process-group member (grandchild, TERM-ignoring, plain sleeper) |
| `lifecycle/16_cli_parent_death_real_pi.test.mjs` | Same as 14 with a real parent pi and real child pi driven by a model: every process in the parent's tree (child pi, CLI program, grandchild) is gone for INT/TERM/HUP/KILL; tracked by pid, not machine-wide counts. Skips without credentials |

## P1 exit-criteria coverage map

| Row (spec row) | Test |
|---|---|
| run C: throwing extension aborts, exit 1, nothing written | `live/29_p1_exit_criteria` "run C: an extension throwing on load aborts the child with exit 1 and writes nothing" |
| run D: non-registering template leaves built-in live | `live/29_p1_exit_criteria` "run D (raw pi): an extension that loads but does not register leaves the built-in write live" |
| run D inverted: runtime aborts on the same shape | `live/21_runtime` "live: run D inverted - non-registering template aborts before message_start"; `live/24_load_failure_report` "(e) unconfirmable restriction (non-registering template) aborts before any message_start or tool call" |
| Appendix B test 3: typo'd key aborts, nothing written | `live/21_runtime` "live: Appendix B test 3 - typo'd key aborts, exit 1, nothing written"; `unit/21_runtime` "typo'd key blockedPath throws before install, even with a good sibling" |
| Appendix B test 4: config edit effective next dispatch | `live/21_runtime` "live: Appendix B test 4 - config edit takes effect on next dispatch"; `integration/22_dispatch_validation` "config edited between two dispatches is picked up" |
| §3b table assertion: built-ins ⊆ classified set | `unit/16_escape_hatch_table` "table covers all ten built-ins"; `unit/18_builtin_drift` "known built-ins yield no unknowns"; `live/18_builtin_drift` "real pi: no drift diagnostic" |
| §3b `ck_index` row | `unit/17_conflict_rule` "restricted agent with ck_index conflicts regardless of capability", "unrestricted agent with ck_index is valid", "ck_semantic and ck_hybrid never conflict with a restriction"; `integration/22_dispatch_validation` "restricted agent with ck_index is rejected at dispatch regardless of blockedPaths and cwd" |
| run G (write + bash) rejected | `unit/17_conflict_rule` "restricted write + bash conflicts (run G)"; `integration/22_dispatch_validation` "restricted write + bash (run G) is rejected, nothing spawned, both tools and both resolutions named"; `integration/23_quarantine` tests |
| run H2 (write + edit) rejected | `unit/17_conflict_rule` "restricted write + edit conflicts (run H2)"; `integration/22_dispatch_validation` "restricted write + edit (run H2) is rejected, nothing spawned"; `integration/29_p1_exit_criteria` "run H2 shape (write restricted + edit) is quarantined at session start and refused at dispatch" |
| drift guard: registry enumeration | `live/14_registry_enumeration` "Appendix E — getAllTools throws at load, enumerates built-ins and extension tools from session_start" |
| drift guard: tool re-description | `live/15_tool_redescribe` "Appendix F — re-registering a tool at session_start replaces the description the model sees" |
| drift guard: built-in names | `unit/18_builtin_drift`, `live/18_builtin_drift` |
| Appendix D task delivery (D1, D2, D3) | `live/07_prerequisite_measurements` "Appendix D1/D3 — piped stdin reaches the model verbatim, no option parsing"; "Appendix D2 — piped stdin is not subject to @file expansion" |

The P0 rows of §6b (run B, Appendix B test 2, `--no-extensions` + `-e`, `--no-context-files`, process-group kill) are in `live/07_prerequisite_measurements`.

## P3 coverage map (P3 rows)

| Row | Test |
|---|---|
| P3 (a) no second program | `unit/55_cli_matcher`; `integration/58_cli_execution` (literal argv, nothing else spawned); `live/54_cli_execution`; `live/55_cli_system` (real model, positive control); `AGENTS.md` manual check 17 |
| P3 (b) closed grammar | `unit/55_cli_matcher`; `integration/58_cli_execution` (no spawn on rejection); `integration/57_cli_registration` (registered tool rejects a bad argv before any spawn) |
| P3 (c) child-only registration | `integration/56_cli_wiring` (unchanged `subagent` description); `integration/57_cli_registration` (parent never imports the template or registers a CLI tool); `live/53_cli_registration`; `live/55_cli_system` (provider payloads) |
| P3 (d) fail closed | `unit/54_cli_config`; `integration/56_cli_wiring` (quarantine and dispatch refusal); `integration/57_cli_registration` (child throws at load); `integration/60_cli_scaffold`; `live/53_cli_registration`, `live/55_cli_system` (real child, exit 1); manual checks 18, 19 |
| P3 (e) limits and margin | `unit/54_cli_config` (bounds, margin); `integration/58_cli_execution` (timeout, escalation, cap, reaping); `integration/56_cli_wiring` and `integration/60_cli_scaffold` (margin refusal); `lifecycle/14_cli_parent_death`, `lifecycle/15_cli_timeout_group`, `lifecycle/16_cli_parent_death_real_pi`; manual checks 20, 21 |
| P3 (f) markers, no streaming | `integration/58_cli_execution` (exact marker formats, marker order, exit code/signal line); `AGENTS.md` manual check 20 |
| P3 (g) `exec` rule | `unit/16_escape_hatch_table`, `unit/17_conflict_rule`; `integration/56_cli_wiring`, `integration/60_cli_scaffold`; manual check 18 |
| P3 (h) scaffold both ways | `integration/60_cli_scaffold`; manual check 19 |
| attribution | `unit/47_cross_list`, `integration/61_cli_attribution` |
| Appendix H re-assertions | `live/52_p3_registration`, `live/53_cli_registration` |
| docs | `AGENTS.md` manual check 22 (doc-derived: a CLI agent written from `extensions/subagent/CLI_TOOLS.md` alone validates and runs) |

## support/

| Module | Purpose |
|---|---|
| `support/paths.mjs` | `REPO_ROOT`, `TESTS_ROOT`, `FIXTURES`, `FAKE_PI`, `mkTmpDir` |
| `support/src.mjs` | Source paths (`SRC()`, `importSrc()`, `EXTENSION_ENTRY`, `DISPATCH`, `RUNTIME`, `GUARD`, …). Use these instead of hard-coded `../extensions/...` paths. |
| `support/helpers.mjs` | Fake `$HOME`, agent/config writers, `runPi`, `runPiRpc`, event parsing, `cleanup`, `runWithWriteAttempt` |
| `support/cli-fixtures.mjs` | CLI fixture binaries (argv recorder, sleeper, flooder, ignoreterm, exitcode, selfsignal, partial, slowterm, holder, floodignore, rawbytes, silent, emitter, grandparent, detacher) and CLI config/agent writers. `makeCliFixtures()` uses an auto-deleted temp dir; `createCliFixturesIn(dir)` creates them in a directory you choose (e.g. under `$TMPDIR`) without deleting it. Recorded pids are SIGKILLed on process exit, and via `fx.cleanup()`, only if `ps -o lstart` still matches the recorded start. Remove a custom dir yourself. |
| `support/live.mjs` | `hasCredentials()`, the `liveTest` skip wrapper, `writeNonRegisteringProbe` |
| `support/unit-harness.mjs` | In-memory `AgentDefinition`, minimal `ResolvedConfig`, stub `ExtensionAPI`/`ctx` to call the real `subagent` tool's `execute()` |
| `support/dispatch-harness.mjs` | Integration harness: loads the extension with child spawns pointed at fake-pi |
| `support/lifecycle-scripts.mjs` | Child scripts used by the lifecycle tests |
| `support/setup-unit-test-deps.mjs` | Symlinks pi's injected packages into `node_modules/` (run by `pretest`) |

## The fake-pi seam

`fixtures/fake-pi.mjs` stands in for the real `pi` binary the dispatcher spawns (pointed to via `PI_SUBAGENT_PI_BIN`). It answers `--version`, then emits a scripted, byte-exact NDJSON event sequence on stdout and exits with a scripted code. No network, no credentials. The real spawn path still runs: argv building, stdout decoding, watchdogs, output capping, listener cleanup. Bug 4 (UTF-8 chunk boundary) can be reproduced deterministically because the fake child writes the two halves of a multi-byte character as two separate writes.

Environment variables:

- `FAKE_PI_SCRIPT` — path of the JSON script (events, timing, exit code) the fake child plays.
- `FAKE_PI_LOG` — file the fake child appends `pid phase timestamp` lines to (used to count spawns).
- `FAKE_PI_CAPTURE` — file the fake child appends one JSON line `{ argv, env }` to per run, so tests can assert on what the dispatcher passed.

`support/dispatch-harness.mjs` (`fakePiOverlay`, `makeDispatchEnv`) sets these together with `PI_SUBAGENT_PI_BIN`.

## The RPC observation channel

`session_start` diagnostics are raised with `ctx.ui.notify(...)`. Under `-p` / `--mode json`, pi binds no UI context, so `notify` is a no-op there (verified against pi 0.85.1: `modes/print-mode.js` calls `bindExtensions()` without a `uiContext`, and `setUIContext(undefined, mode)` falls back to `noOpUIContext`). Tests that scraped stdout/stderr in that mode got false negatives.

`runPiRpc` in `support/helpers.mjs` uses `--mode rpc`, sends no prompt (no model call, no cost), and collects the `extension_ui_request` / `method: "notify"` lines pi emits during `bindExtensions()` at session start. Use it for any assertion on session-start diagnostics.

## Live-model tests and skipping

Tests that need a model: `live/14`, `live/15`, `live/20`, `live/21` ("live:" tests: Appendix B tests 3 and 4, run D inverted), `live/24` (e), `live/25`, `live/29` (runs C and D), and the CLI/P3 tests `live/52` to `live/55` and `lifecycle/16`. `live/07` and `live/18` also start real sessions.

Skipping uses `hasCredentials()` in `support/live.mjs`: true when a known provider variable (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `AWS_ACCESS_KEY_ID`, `AWS_PROFILE`, `AZURE_OPENAI_API_KEY`, `MISTRAL_API_KEY`, `GROQ_API_KEY`, `XAI_API_KEY`) is non-empty, or when `auth.json` in `$PI_CODING_AGENT_DIR` (default `~/.pi/agent`) is a non-empty JSON object. Tests that need the model to attempt a write retry once with a stronger instruction (`runWithWriteAttempt`) and skip if it still does not try. Only claim a full run when credentials exist.

## Changing the pi version: the Appendix H re-assertions

The CLI tools depend on the measured behaviour measured on pi 1.5.0 (a new tool name is governed by the `--tools` allowlist, description/snippet/guidelines placement, registry ownership, duplicate registration). `live/52_p3_registration` and `live/53_cli_registration` re-assert it, so a pi upgrade that changes it fails there. When verifying a new pi version (procedure in `AGENTS.md`), run those two files first, then the manual checks 17 to 22, and update the version mentions listed there.

## Notes on test design

- Where the spec leaves wording open (e.g. diagnostic text), assertions use permissive regexes for the required substance (the offending path, agent or key), not exact strings.
- `live/07_prerequisite_measurements.test.mjs` does not load the extension. It re-checks the `pi` behaviour the design depends on (Appendix D, run B, `--no-extensions` + explicit `-e`, `--no-context-files` ancestor suppression, load-time env readability, process-group reaping), so a `pi` upgrade that breaks one of these fails there first.
- The three `09_` tests (`unit/09_output_cap_and_concurrency_stop`, `integration/09_dispatch_runtime_limits`, `lifecycle/09_terminate_group`) were checked by bisection: they fail against the pre-fix source (commit `d8d07c3`) and pass against the current source.
