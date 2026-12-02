# Subagent extension — test suite

Tests for `extensions/subagent/`, covering dispatch, tool-restriction templates, provenance/cross-list and CLI tools. The later manual checks 11-16 (default agent scope, trust gate, skills, containment, watchdogs, truncation) and the CLI-tool system checks are exercised by the manual checks in the repo's `AGENTS.md`, in addition to the unit and integration tests below. Most tests import modules from `extensions/subagent/` directly; the rest drive the real `pi` binary. Assertions target behaviour the spec requires, not incidental implementation detail.

## Layout

| Folder | Kind | Needs |
|---|---|---|
| `unit/` | Pure module tests: import a source file, call it in-process. No `pi` process, no model, no network. Fast. | Node ≥ 22.18 (default type stripping of erasable TypeScript; no flags), pi package symlinks (see below), `git` for a few path tests |
| `integration/` | Drive the real extension modules (`index.ts`, `dispatch.ts`, `run/spawn.ts`, …) end to end, with child spawns going to `fixtures/fake-pi.mjs` instead of real `pi`. No model credentials. | as `unit/` |
| `live/` | Spawn the real `pi` binary. Some tests only start a session and read diagnostics (no model call); tests named `live:` or listed under "Live-model tests" need a working model and skip without credentials. | `pi` on `$PATH` (verified 1.6.1), `git`, `bash`, model credentials for the live-model tests |
| `lifecycle/` | Process lifecycle: real processes, signals, process groups, parent death, descendant reaping, pipe holders. No model. | POSIX, `bash`, `perl` or `python3` (for `getsid` on macOS) |
| `support/` | Shared helpers, not tests (see below). TypeScript, checked by `npm run typecheck`. | |
| `fixtures/` | `fake-pi.mjs`, `bug8_probe.mjs`, `agent_dir_throws_probe.mjs`, `p3_*_ext.mjs`, `templates/` test templates. Everything here stays `.mjs` (it is spawned by path, loaded by pi or by the template registry) and is type-checked with `// @ts-check` plus JSDoc. See "The fake-pi seam". | |

Files are numbered; the same number in several folders means one topic split by kind (e.g. `unit/21_runtime`, `live/21_runtime`).

## Running

```sh
npm test               # everything: unit, integration, lifecycle, live
npm run test:unit      # unit + integration: the fast loop, no real pi, no model
npm run test:lifecycle # lifecycle only
npm run test:live      # live only (real pi)
npm run typecheck      # tsc --noEmit over extensions/ and tests/; Node strips types without checking them
npm run typecheck:tests # tsc --noEmit over tests/ only
```

`pretest` (`node tests/support/setup-unit-test-deps.ts`) runs only for `npm test`, not for the `test:*` scripts. After a fresh install, or after `node_modules` was reinstalled, run it once by hand before any `test:*` script:

```sh
node tests/support/setup-unit-test-deps.ts
```

It symlinks the packages the pi runtime normally injects into an extension (`@earendil-works/pi-coding-agent`, `pi-ai`, `pi-tui`, `typebox`) from the globally installed `pi` into a local, gitignored `node_modules/`. Without it, importing `dispatch.ts` fails with `Cannot find package '@earendil-works/pi-coding-agent'`.

Expected result of `npm test`: 0 failures, 1 skip (§6c empty-PATH in `live/08`), more skips without model credentials.

When tests run inside a subagent, `PI_SUBAGENT_*` variables (`PI_SUBAGENT_PARENT_PID`, `PI_SUBAGENT_TEMP_DIR`, `PI_SUBAGENT_TAG`, `PI_SUBAGENT_NESTING`, `PI_SUBAGENT_DIR`) are set. Depending on which are present, the extension loads as a leaf (registers nothing) or as a nested dispatcher that talks to the parent's budget coordinator, so real-pi tests fail or pass vacuously. Unset every one of them (`PI_SUBAGENT_PI_BIN`, the pi locator, is kept):

```sh
env $(env | sed -n -e '/^PI_SUBAGENT_PI_BIN=/d' -e 's/^\(PI_SUBAGENT_[A-Z_]*\)=.*/-u \1/p') npm test
```

`runPi` and `runPiRpc` in `support/helpers.ts` additionally scrub them (`subagentEnvScrub()` in `support/live.ts`) before applying their own `extraEnv`, so a test that wants one of them set passes it explicitly.

## File map

### unit/

| File | Covers |
|---|---|
| `unit/00_no_any.test.ts` | test support: the tokenizer-based scan for explicit `any` and unreasoned `@ts-ignore`/`@ts-nocheck`/`@ts-expect-error` in `tests/**/*.ts` |
| `unit/00_support_probe_output.test.ts` | test support: the validated readers in `support/probe-output.ts` (`parseCaptureProbeState`, `payloadSystemText`, …) |
| `unit/00_support_process.test.ts` | test support: `parseReady*` payload parsers of `lifecycle-scripts.ts`, `startNode`, `findKind` |
| `unit/00_support_typed.test.ts` | test support: `SRC_FILES`, `importSrc`, `asAbsDir`, `makeResolvedConfig`, agent writers, `events.ts` / fake-pi / pid-record parsers, `withEnv`, `dispatchOnce` |
| `unit/09_output_cap_and_concurrency_stop.test.ts` | `BUG_REPORT_PHASE_0.md` Bugs 5, 6: output cap includes markers (§1e), concurrency stop and skipped tasks (§1b) |
| `unit/16_escape_hatch_table.test.ts` | §3b escape-hatch table: all built-ins classified, universal hatches, `ck_*` rules, unclassified tools |
| `unit/17_conflict_rule.test.ts` | §3b conflict rule: runs G and H2, template exemption, `ck_index`, ordering; CLI tool + `exec` hatch, `Bash`/` bash` variants, a tool named `cli`, bad `cliTools` entries, unclassified, write restriction (`exec` rule) |
| `unit/18_builtin_drift.test.ts` | §3b / §6b built-in name drift guard |
| `unit/19_template_validation.test.ts` | §3a/§3c template resolution and config validation, name safety, symlinks, contract |
| `unit/20_restricted_write.test.ts` | §3a restricted `write` template: blocked paths, traversal, symlinks, case, `~`, `@`, URLs, drift vs pi's `resolveToCwd` |
| `unit/21_runtime.test.ts` | §3c subagent runtime: fail-closed load (Appendix B test 3), `findUnconfirmed`, `findUnlistedActive` |
| `unit/27_scaffold.test.ts` | §4 scaffolding routine: refusals, scopes, force/rollback |
| `unit/30_has_credentials.test.ts` | test support: `hasCredentials()` skip rule |
| `unit/31_child_event_parser.test.ts` | §1e child event-stream parser tolerance |
| `unit/32_watchdog.test.ts` | §1a `Watchdog`: idle, per-call `toolIdleMs`, `toolAbsoluteMs`, fire-once, reset, `stop()`, no step limit, POSIX-only guard |
| `unit/33_tree.test.ts` | §1a process-tree logic on synthetic tables: nesting, tagged orphans, sessions, own-process exclusion, cycles, pid reuse |
| `unit/34_paths.test.ts` | §1c/§3a `shared/paths.ts`: `isWithin`, `realpath` (`..`, symlink escape, nonexistent), `normalizePath`, `globToRegExp` `**`, `containmentRoot` |
| `unit/35_invocation_argv.test.ts` | §5b `childEnv` scrub, §1f/§5a `wrapTask`, §5 `buildExtensionArgs` order, §6c `looksLikePi` |
| `unit/36_containment.test.ts` | §1c `resolveCwd` containment (`..`, symlink escape, wrong-case allowlist entry), `findBlockingPattern` traversal and symlinks |
| `unit/37_config_allowlist.test.ts` | §1b `cwdAllowlist` entry validation (relative, glob, `..`, missing, root, home) |
| `unit/38_concurrency.test.ts` | §1b `mapWithConcurrency`: input-order results, per-item error isolation |
| `unit/40_parent_guard_shared_state.test.ts` | `parent-guard.ts` loaded twice shares one spawn-tracking set |
| `unit/42_terminate_async.test.ts` | `terminateGroup` with an async snapshot: no event-loop blocking, resolves once the root is gone |
| `unit/43_config_bounds.test.ts` | §1b config key typo suggestions and bounds |
| `unit/44_output_cap_utf8.test.ts` | §1e `capText` never exceeds the cap or splits a multi-byte sequence (seeded property) |
| `unit/46_suggest.test.ts` | `shared/suggest.ts` Levenshtein and "did you mean" rules |
| `unit/47_cross_list.test.ts` | §2b cross-list attribution rules (template, CLI tool, shadowed built-in, extension, unattributed) |
| `unit/49_provenance_env.test.ts` | §5b `childEnv` pins (fff mode) and scrubs, provenance |
| `unit/50_version_notice.test.ts` | §6a verified-version mismatch notice |
| `unit/53_validation_dedup.test.ts` | unattributed-tool diagnostics emitted once, not duplicated |
| `unit/54_cli_config.test.ts` | §3d/§3e CLI config model: strict schema, unbounded-grammar rejection, limit bounds and margin, binary checks, tool-name rules, bounded prompt contribution |
| `unit/55_cli_matcher.test.ts` | §3e closed grammar: the pure argv matcher: longest subcommand path, exact flags, `=value` rule, dash-leading values, `--`/`endOfOptions`, positional bounds, token limits, shell-metacharacter tokens kept literal or rejected |
| `unit/56_cli_fixtures.test.ts` | CLI fixture binaries from `support/cli-fixtures.ts` (argv recorder, sleeper, flooder, grandchild, setsid detacher, ignore-SIGTERM, exit-code, self-signal, partial-output, shell/interpreter symlinks, crash-time cleanup) and the CLI config/agent writers |
| `unit/57_scaffold_target.test.ts` | scaffold project-agents target: git-root fallback, nearest existing `.pi/agents`, ancestor below the git root is writable, one above the git root is refused |
| `unit/58_scaffold_args_and_names.test.ts` | `/scaffold-agent` argument parsing (`--block-write` needs a non-empty glob), `planScaffold` rejection of the dispatcher extension name and path-unsafe skills/extensions entries, rollback of created parents when a write fails |
| `unit/59_discovery_strict_frontmatter.test.ts` | strict frontmatter list parsing and discovery skipping agents with a malformed `tools`/`skills`/`extensions`/`contextFiles`/`name` field |
| `unit/60_trust.test.ts` | `approveFlagPresent` and `isProjectAffirmativelyTrusted`: trust store state against `-a` and the context trust answer |
| `unit/61_cross_list_same_stem.test.ts` | a stem present as both `.config.json` and `.cli.json` is attributed `cli` with no template clash; template-only stems still clash |
| `unit/62_process_lifecycle.test.ts` | process-tree and lifecycle edge cases: group-only signalling, reused session leaders, blind `reapSync`, sessions file parsing and sampling, `parentGone` errno handling, lifecycle loaded twice |
| `unit/63_worktree_discovery.test.ts` | git worktree handling: nearest `.pi/agents` across linked worktrees, `mainWorktreeRoot` for genuine, forged, submodule, bare and no-git cases, cache clearing, `GIT_*` env immunity, scaffold context in worktrees |

### integration/ (fake-pi)

| File | Covers |
|---|---|
| `integration/09_dispatch_runtime_limits.test.ts` | Bugs 1, 2, 3, 4, 7: retained-bytes bound, per-agent concurrency, project-controlled extension rejection, UTF-8 chunk split, abort-listener leak |
| `integration/12_self_guard.test.ts` | §5 the dispatcher never loads itself into a child (names, symlinks, hard links, packages) |
| `integration/22_dispatch_validation.test.ts` | §3b/§3c dispatch-time validation (runs G, H2, `ck_index`, Appendix B test 4) |
| `integration/23_quarantine.test.ts` | §3b session-start quarantine and re-registered description |
| `integration/24_load_failure_report.test.ts` | §3c load-failure vs failed vs ok classification (a)–(d) |
| `integration/25_runtime_spawn.test.ts` | §3c/§5 child argv: runtime `-e`, `PI_SUBAGENT_DIR`, `--tools`, fail-closed |
| `integration/26_model_override.test.ts` | per-task model override |
| `integration/28_scaffold_entrypoints.test.ts` | §4 `/scaffold-agent` command and tool entry points |
| `integration/29_p1_exit_criteria.test.ts` | Run H2 shape quarantined and refused |
| `integration/39_task_isolation.test.ts` | one failing task does not take down siblings; config added after validation still loads the runtime; unreadable `tools/` refuses the spawn |
| `integration/41_stage_a1.test.ts` | exit 0 with a provider error on the last message is `failed`, not `ok` |
| `integration/42_agent_dir_throws.test.ts` | extension loads and refuses dispatch cleanly when `getAgentDir` throws |
| `integration/45_stdout_line_buffer.test.ts` | child stdout line buffering: several events per chunk, split events, final event without newline |
| `integration/48_cross_list_dispatch.test.ts` | §2b cross-list quarantine and dispatch refusal, nothing spawned |
| `integration/54_bug_hunt_fixes.test.ts` | retained-buffer head+tail retention, header truncation flag and related bug-hunt fixes |
| `integration/55_default_scope.test.ts` | §2 default `agentScope` "both": project first, user fallback, project overrides same name |
| `integration/56_cli_wiring.test.ts` | §3c/§3e/§4 CLI configs wired into discovery, session-start quarantine, dispatch refusal and the child loader: each broken-config class, CLI-only agent accepted, strays still rejected, `cli` kept off the override path, unchanged `subagent` description (child-only registration, fail closed, margin) |
| `integration/57_cli_max_items.test.ts` | The `args` schema `maxItems` equals `MAX_ARGS` (100) in the template parameters and in a registered tool |
| `integration/57_cli_registration.test.ts` | §3e/Appendix G/H the child runtime registers one tool per CLI config through the shared `cli` template (args-only schema with `maxItems`/`maxLength`, bounded prompt contribution), throws at load on each broken-config class, extends the session-start ownership check to CLI tools (exit 1 on any mismatch), the registered tool rejects a bad argv before any spawn and its description carries the execution text, and structural assertions that the parent never imports the template nor registers a CLI tool |
| `integration/58_cli_execution.test.ts` | §3e no second program, limits, markers: CLI execution through the shared template with the fixtures: literal argv and cwd, no spawn on matcher rejection, timeout/ignore-SIGTERM escalation, output cap and UTF-8 boundary, backpressure, exit code/signal line, marker order, grandchild and setsid-detacher reaping through the call's own pid tree, concurrent calls and a tag-sharing outsider surviving another call's exit/timeout/cap cleanup (snapshot tags injected so it runs on macOS), AbortSignal, cap+timeout together, exit during grace, no spurious timeout marker, post-timeout wall-time bound including a hanging snapshot, empty/binary output, bad cwd and spawn failure leaving nothing tracked |
| `integration/58_cli_termabort.test.ts` | `runCli` termination edge cases: a never-resolving `terminateGroup` is abandoned within grace + slack and not called again, a spawn error with an already-aborted signal and a normal completion leave no timers and nothing tracked |
| `integration/59_cli_linux_reap.test.ts` | Runs the 58 suite inside a `node:24-slim` Docker container (real `/proc` environ tags); skipped without docker or the image, or on Linux |
| `integration/60_cli_scaffold.test.ts` | Scaffolding CLI configs through the tool and the command: byte-identical files, refusals that write nothing, typo'd template key hint, advisory flag warnings, never-clobber and project approval (scaffold both ways) |
| `integration/61_cli_attribution.test.ts` | A CLI tool is attributed as its own kind (`cli`) in session-start diagnostics, scaffold warnings and dispatch provenance, never as unattributed or a template override |
| `integration/62_model_guard.test.ts` | a model starting with `-` (per-task override, session fallback, agent frontmatter) is refused at dispatch with the exact error and nothing spawned, across empty/unreadable/non-empty model lists; `runTask` final guard; discovery skips such an agent and diagnoses it; the agent is refused as unknown at dispatch and reported at session_start; a valid model still spawns |
| `integration/63_dispatch_behaviors.test.ts` | dispatch behaviours: error/partial text, truncation flag, progress snapshots, mixed single/batch refusal, `maxTasks`, exit classification, `contextFiles` with allowlisted cwd, worktree cwd, abort and batch timeout, spawn ENOENT, stderr tail |
| `integration/64_confirm_project_agents.test.ts` | `confirmProjectAgents`: default true prompts via confirm for an untrusted project, declining spawns nothing, false skips the prompt with one warning notify and runs, headless runs still refuse, a trusted project never prompts or notifies |
| `integration/64_display_compaction_probe.test.ts` | display-item compaction under `retainedBytesPerTask`: many tool events then a short answer stay `ok`, one turn, untruncated |

### live/ (real pi)

| File | Covers |
|---|---|
| `live/01_config.test.ts` | §1b global config: defaults, closed schema, `cwdAllowlist` checks |
| `live/02_agent_discovery.test.ts` | §2, §2a, §2c discovery, identity, diagnostics |
| `live/07_prerequisite_measurements.test.ts` | §6b prerequisite rows and Appendix D against raw `pi`, without this extension |
| `live/08_invocation_env.test.ts` | §6c pi binary resolution (one test skipped by design) |
| `live/14_registry_enumeration.test.ts` | Appendix E, drift guard (live model) |
| `live/15_tool_redescribe.test.ts` | Appendix F, drift guard (live model) |
| `live/18_builtin_drift.test.ts` | §3b no drift diagnostic on real pi |
| `live/20_restricted_write.test.ts` | §3a restricted write end to end (live model) |
| `live/21_runtime.test.ts` | §3c runtime, Appendix B tests 3 and 4, run D inverted (live model) |
| `live/24_load_failure_report.test.ts` | §3c (e) unconfirmable restriction aborts (live model) |
| `live/25_runtime_spawn.test.ts` | §3c/§5 restricted agent end to end (live model) |
| `live/29_p1_exit_criteria.test.ts` | §6b runs C and D (live model) |
| `live/51_fff_pin.test.ts` | §5b/Appendix I fff pin: with the pin `grep` comes from fff despite a hostile parent mode; counter-case without a pin (skips if fff is absent) |
| `live/52_p3_registration.test.ts` | Appendix H re-assertions on the installed pi: allowlist governs new tool names, description/snippet/guidelines placement, placeholder present, registry source/scope/path, duplicate-name conflict, no built-in collision (skips without credentials) |
| `live/53_cli_registration.test.ts` | Real pi child loads the runtime with a CLI config: tool owned by the runtime, active and advertised (description in the tool entry, guidelines in the system prompt), absent in a sibling run without it; a broken config aborts with exit 1 before any model message. Does not execute the tool. Skips without credentials |
| `live/54_cli_execution.test.ts` | Real pi child with a CLI-only agent calls the tool once; argvrec records the exact argv (skips without credentials) |
| `live/55_cli_system.test.ts` | CLI system level: child-only registration: parent and sibling payloads carry no CLI tool or description; fail closed in the real child for six broken-config classes (exit 1, no `message_start`); a real model uses the tool while its attempts at a second program are refused (positive control: attempt and refusal visible, one invocation recorded). Skips without credentials |

### lifecycle/

| File | Covers |
|---|---|
| `lifecycle/09_terminate_group.test.ts` | Bug 8: `terminateGroup` SIGKILL escalation with an otherwise empty event loop |
| `lifecycle/10_parent_death.test.ts` | §1a Bug A: parent INT/TERM/KILL reaps child groups and temp dirs, host SIGINT handler respected |
| `lifecycle/11_descendant_reap.test.ts` | §1a Bug B: TERM-ignoring and daemonized descendants reaped |
| `lifecycle/13_pipe_holder.test.ts` | §1a Bug C: detached descendant holding stdout does not hang the dispatch |
| `lifecycle/14_cli_parent_death.test.ts` | Parent INT/TERM/HUP/KILL during a long CLI call, stand-in child: no child, CLI program or grandchild left |
| `lifecycle/15_cli_timeout_group.test.ts` | A CLI call killed by its own timeout leaves no process-group member (grandchild, TERM-ignoring, plain sleeper) |
| `lifecycle/16_cli_parent_death_real_pi.test.ts` | Same as 14 with a real parent pi and real child pi driven by a model: every process in the parent's tree (child pi, CLI program, grandchild) is gone for INT/TERM/HUP/KILL; tracked by pid, not machine-wide counts. Skips without credentials |

## Tool restriction coverage map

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

The prerequisite rows of §6b (run B, Appendix B test 2, `--no-extensions` + `-e`, `--no-context-files`, process-group kill) are in `live/07_prerequisite_measurements`.

## CLI tools coverage map

| Row | Test |
|---|---|
| no second program | `unit/55_cli_matcher`; `integration/58_cli_execution` (literal argv, nothing else spawned); `live/54_cli_execution`; `live/55_cli_system` (real model, positive control); `AGENTS.md` manual check 17 |
| closed grammar | `unit/55_cli_matcher`; `integration/58_cli_execution` (no spawn on rejection); `integration/57_cli_registration` (registered tool rejects a bad argv before any spawn) |
| child-only registration | `integration/56_cli_wiring` (unchanged `subagent` description); `integration/57_cli_registration` (parent never imports the template or registers a CLI tool); `live/53_cli_registration`; `live/55_cli_system` (provider payloads) |
| fail closed | `unit/54_cli_config`; `integration/56_cli_wiring` (quarantine and dispatch refusal); `integration/57_cli_registration` (child throws at load); `integration/60_cli_scaffold`; `live/53_cli_registration`, `live/55_cli_system` (real child, exit 1); manual checks 18, 19 |
| limits and margin | `unit/54_cli_config` (bounds, margin); `integration/58_cli_execution` (timeout, escalation, cap, reaping); `integration/56_cli_wiring` and `integration/60_cli_scaffold` (margin refusal); `lifecycle/14_cli_parent_death`, `lifecycle/15_cli_timeout_group`, `lifecycle/16_cli_parent_death_real_pi`; manual checks 20, 21 |
| markers, no streaming | `integration/58_cli_execution` (exact marker formats, marker order, exit code/signal line); `AGENTS.md` manual check 20 |
| `exec` rule | `unit/16_escape_hatch_table`, `unit/17_conflict_rule`; `integration/56_cli_wiring`, `integration/60_cli_scaffold`; manual check 18 |
| scaffold both ways | `integration/60_cli_scaffold`; manual check 19 |
| attribution | `unit/47_cross_list`, `integration/61_cli_attribution` |
| Appendix H re-assertions | `live/52_p3_registration`, `live/53_cli_registration` |
| docs | `AGENTS.md` manual check 22 (doc-derived: a CLI agent written from `extensions/subagent/CLI_TOOLS.md` alone validates and runs) |

## support/

| Module | Purpose |
|---|---|
| `support/paths.ts` | `REPO_ROOT`, `TESTS_ROOT`, `FIXTURES`, `FAKE_PI`, `mkTmpDir`; branded `AbsDir` (`asAbsDir` asserts an absolute path) |
| `support/src.ts` | Source paths (`SRC()`, `SRC_FILES`, `EXTENSION_ENTRY`, `DISPATCH`, `RUNTIME`, `GUARD`, …) and the typed loader `importSrc<M>(path, query?)`. Use these instead of hard-coded `../extensions/...` paths. |
| `support/types.ts` | Type-only barrel over the extension and pi types (`AgentDefinition`, `ResolvedConfig`, `TaskResult`, `ExtensionAPI`, `SubagentParams`, …) |
| `support/events.ts` | Validating parsers for pi JSONL (`parsePiEvent(s)`, `toolEnds`, `notifications`) and for the `subagent` tool details (`parseSubagentDetails`, `parseTaskResult`, `isTimeoutStatus`) |
| `support/agents.ts` | `AgentSpec`, `agentDefinition`, `materializeAgent`, `invalidJson` (deliberately invalid config). The main writer of `AGENT.md` and `tools/*.json`; `cli-fixtures.writeCliConfig`, `helpers.writeGlobalSubagentConfig` and `dispatch-harness.makeDispatchEnv` also write config files directly. |
| `support/config.ts` | `makeResolvedConfig` (derived from the source `DEFAULT_CONFIG`), `writeGlobalConfig` |
| `support/fake-pi-script.ts` | The fake-pi script format (`FakePiScript`, `FakePiCapture`, `FAKE_PI_ENV`), the NDJSON event builders `ev`, `messageScript`, `parseFakePiCapture` |
| `support/probe-output.ts` | Validated readers for what the live probe extensions write (`parseCaptureProbeState`, `readJsonFile`) and for provider payloads (`payloadToolNames`, `payloadTools`, `payloadSystemText`) |
| `support/at.ts` | `at(items, index, message?)`: indexed read that asserts the element exists and returns it typed (no `!`) |
| `support/env.ts` | `applyEnv` / `withEnv`: set an env overlay and restore it afterwards (an `undefined` value deletes the key) |
| `support/process.ts` | `alive`, `waitFor`, `sleep`, `startNode`, `NODE_ARGS` (also used by `integration/58_cli_execution`: `alive`, `sleep`, `waitFor`, and the lifecycle tests), plus `pidOf` |
| `support/helpers.ts` | Fake `$HOME`, global config writer, `runPi`/`runPiRpc` (discriminated `PiRun`, `assertExited`), `cleanup`, `runWithWriteAttempt` |
| `support/cli-markers.ts` | Builders for the CLI output markers (`timeoutMarker`, `truncationMarker`, `exitMarker`, `exitMarkerAnyOf`, `escapeRegExp`); the source builds them inline in `formatCliResult` and exports no builder, so the format is spelled once here |
| `support/cli-tool.ts` | Typed fakes for the CLI tool tests: `installFakeCliTool`, `textOf`, `parseArgsSchema` (validated view of a tool's parameter schema), `makeFakeRuntimePi`/`asRuntimeApi` (registry and session-start fake for `createRuntime`), `makeForbiddenRuntimePi` |
| `support/cli-fixtures.ts` | CLI fixture binaries (argv recorder, sleeper, flooder, ignoreterm, exitcode, selfsignal, partial, slowterm, holder, floodignore, rawbytes, silent, emitter, grandparent, detacher) and CLI config/agent writers; typed pid/invocation records (`PidRecord`, `parsePidRecord`). `makeCliFixtures()` uses an auto-deleted temp dir; `createCliFixturesIn(dir)` creates them in a directory you choose (e.g. under `$TMPDIR`) without deleting it. Recorded pids are SIGKILLed on process exit, and via `fx.cleanup()`, only if `ps -o lstart` still matches the recorded start. Remove a custom dir yourself. |
| `support/live.ts` | `hasCredentials()`, the `liveTest` skip wrapper, `writeNonRegisteringProbe`, `subagentEnvScrub()` / `SUBAGENT_ENV_SCRUB` (unset every `PI_SUBAGENT_*` variable except `PI_SUBAGENT_PI_BIN` for a real pi spawn) |
| `support/unit-harness.ts` | Typed stub `ExtensionAPI`/ctx (`makeFakeExtensionApi`, `makeFakeCtx`, `requireTool`) to call the real `subagent` tool's `execute()` |
| `support/dispatch-harness.ts` | Integration harness: loads the extension with child spawns pointed at fake-pi (`makeDispatchEnv`, `withEnv`, `loadExtension`, `dispatchOnce`) |
| `support/lifecycle-scripts.ts` | Child scripts used by the lifecycle tests. The script bodies are JS source strings because they run under `node --input-type=module -e`, which does not strip types. The builders around them are typed |
| `support/no-any-scan.ts` | Tokenizer behind `unit/00_no_any.test.ts` |
| `support/setup-unit-test-deps.ts` | Symlinks pi's injected packages into `node_modules/` (run by `pretest`) |

### Modules that must be imported lazily

Static imports hoist, so a module with import-time environment or filesystem reads would run before a test sets `PI_SUBAGENT_*` / `PI_CODING_AGENT_DIR`. Audit of every module under `extensions/subagent/**` (top-level statements, not function bodies):

- **Import-time environment reads: none.** Every `process.env`, `os.homedir()` and `getAgentDir()` use is inside a function, a default parameter or a lazily called arrow.
- **Import-time filesystem reads (import through `importSrc`, after the env is set):** `dispatch.ts` (`realpath` and `statSync` of its own directory), and therefore its importers `host/subagent-tool.ts` and `index.ts`. The reads do not depend on the environment, but the rule is to default to `importSrc` when in doubt.
- **Import-time process state, no reads:** `process/lifecycle.ts` (module-level maps and a handler table, no handler installed until first use), `parent-guard.ts` (a `Symbol.for` key), `shared/paths.ts` (caches), `tool-templates/registry.ts` and `subagent-runtime.ts` (path constants from `import.meta.url`, a resolver and a runtime factory that read nothing until called). Safe to import statically; use `importSrc` with a query suffix, e.g. `?load=1`, when a test needs a fresh copy of the state (`unit/40_parent_guard_shared_state`).
- **Everything else** (pure constants, schemas, functions) is cleared for static import.
- Not audited: `@earendil-works/pi-coding-agent` itself, which the extension imports. Its `getAgentDir()` reads the environment on each call (`integration/42` relies on that).

### Typing conventions in support/

- The only `as` casts in `support/` are the brand constructors (`asAbsDir`, `SRC()`, `LogPath`/`CapturePath` in `makeDispatchEnv`), the loader `importSrc<M>` (the caller names `M` as `typeof import(path)`), and `asSubagentTool` / `asExtensionApi` / `asExtensionContext` / `asToolContext` / `asCommandContext` in `unit-harness.ts`, and `asRuntimeApi` / `asForbiddenApi` in `cli-tool.ts` (`as unknown as ExtensionAPI`: `createRuntime` takes a full `ExtensionAPI` while the fakes implement only four members; the runtime fake is `satisfies`-checked against `Pick<ExtensionAPI, "registerTool" | "getActiveTools" | "getAllTools">`, `on` left out as overloaded). The one `as` in a test file is `asUntypedArgs` in `unit/55_cli_matcher.test.ts` (deliberately malformed argv fed to `matchArgv`, which the types would reject). There is no `!` and no `any` anywhere under `tests/`. The fake API object is `satisfies`-checked against `Pick<ExtensionAPI, …>` for `registerTool`, `registerCommand` and `getAllTools` (`USED_API_KEYS`); `on` is overloaded in pi's types and is typed only for `session_start`. A new `pi.X` call in the extension is caught at runtime (`pi.X is not a function`), not at compile time. The fake ctx models only what the extension reads (`cwd`, `model`, `modelRegistry.getAvailable`, `isProjectTrusted`, `hasUI`, `ui.notify`, `ui.confirm`); `ctx.notices` records `ui.notify` calls.
- Parse every JSON from outside through `events.ts`, `fake-pi-script.ts` or `cli-fixtures.ts`; never `JSON.parse(...) as T`.
- `makeResolvedConfig` deep-merges `timeouts` over the source `DEFAULT_CONFIG` (the old helper replaced `timeouts` with the partial override and lacked `confirmProjectAgents`).

## The fake-pi seam

`fixtures/fake-pi.mjs` stands in for the real `pi` binary the dispatcher spawns (pointed to via `PI_SUBAGENT_PI_BIN`). It stays `.mjs`: `resolvePiInvocation` runs `process.execPath <file>` only for `.js`/`.mjs`/`.cjs`, and anything else is exec'd directly, which needs the exec bit and a `node` on `PATH` (it would break the empty-PATH test). Its types come from `// @ts-check` plus JSDoc that reference `FakePiScript` in `support/fake-pi-script.ts`, the documented script format shared with the writer (`messageScript`, `ev`). It answers `--version`, then emits a scripted, byte-exact NDJSON event sequence on stdout and exits with a scripted code. No network, no credentials. The real spawn path still runs: argv building, stdout decoding, watchdogs, output capping, listener cleanup. Bug 4 (UTF-8 chunk boundary) can be reproduced deterministically because the fake child writes the two halves of a multi-byte character as two separate writes.

Environment variables:

- `FAKE_PI_SCRIPT` — path of the JSON script (events, timing, exit code) the fake child plays.
- `FAKE_PI_LOG` — file the fake child appends `pid phase timestamp` lines to (used to count spawns).
- `FAKE_PI_CAPTURE` — file the fake child appends one JSON line `{ argv, env }` to per run, so tests can assert on what the dispatcher passed.

`support/dispatch-harness.ts` (`fakePiOverlay`, `makeDispatchEnv`) sets these together with `PI_SUBAGENT_PI_BIN`.

## The RPC observation channel

`session_start` diagnostics are raised with `ctx.ui.notify(...)`. Under `-p` / `--mode json`, pi binds no UI context, so `notify` is a no-op there (verified against pi 0.85.1: `modes/print-mode.js` calls `bindExtensions()` without a `uiContext`, and `setUIContext(undefined, mode)` falls back to `noOpUIContext`). Tests that scraped stdout/stderr in that mode got false negatives.

`runPiRpc` in `support/helpers.ts` (the notification filter is `notifications()` in `support/events.ts`) uses `--mode rpc`, sends no prompt (no model call, no cost), and collects the `extension_ui_request` / `method: "notify"` lines pi emits during `bindExtensions()` at session start. Use it for any assertion on session-start diagnostics.

## Live-model tests and skipping

Tests that need a model: `live/14`, `live/15`, `live/20`, `live/21` ("live:" tests: Appendix B tests 3 and 4, run D inverted), `live/24` (e), `live/25`, `live/29` (runs C and D), and the CLI tests `live/52` to `live/55` and `lifecycle/16`. `live/07` and `live/18` also start real sessions.

Skipping uses `hasCredentials()` in `support/live.ts`: true when a known provider variable (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `AWS_ACCESS_KEY_ID`, `AWS_PROFILE`, `AZURE_OPENAI_API_KEY`, `MISTRAL_API_KEY`, `GROQ_API_KEY`, `XAI_API_KEY`) is non-empty, or when `auth.json` in `$PI_CODING_AGENT_DIR` (default `~/.pi/agent`) is a non-empty JSON object. Tests that need the model to attempt a write retry once with a stronger instruction (`runWithWriteAttempt`) and skip if it still does not try. Only claim a full run when credentials exist.

## Changing the pi version: the Appendix H re-assertions

The CLI tools depend on the measured behaviour measured on pi 1.5.0 (a new tool name is governed by the `--tools` allowlist, description/snippet/guidelines placement, registry ownership, duplicate registration). `live/52_p3_registration` and `live/53_cli_registration` re-assert it, so a pi upgrade that changes it fails there. When verifying a new pi version (procedure in `AGENTS.md`), run those two files first, then the manual checks 17 to 22, and update the version mentions listed there.

## Notes on test design

- Where the spec leaves wording open (e.g. diagnostic text), assertions use permissive regexes for the required substance (the offending path, agent or key), not exact strings.
- `live/07_prerequisite_measurements.test.ts` does not load the extension. It re-checks the `pi` behaviour the design depends on (Appendix D, run B, `--no-extensions` + explicit `-e`, `--no-context-files` ancestor suppression, load-time env readability, process-group reaping), so a `pi` upgrade that breaks one of these fails there first.
- The three `09_` tests (`unit/09_output_cap_and_concurrency_stop`, `integration/09_dispatch_runtime_limits`, `lifecycle/09_terminate_group`) were checked by bisection: they fail against the pre-fix source (commit `d8d07c3`) and pass against the current source.

## Writing a test

A new test is `tests/<folder>/NN_topic.test.ts`. Node runs it through type stripping, `npm run typecheck` checks it.

- **Syntax.** Erasable TypeScript only (no `enum`, namespaces with code, constructor parameter properties). Relative imports carry the `.ts` extension. Type-only imports use `import type` / `type` modifiers (`verbatimModuleSyntax`). Import types from `../support/types.ts`.
- **No `any`.** `unit/00_no_any.test.ts` fails on explicit `any` in `tests/**/*.ts` (comments, strings and the JS script templates are ignored), on `@ts-ignore`/`@ts-nocheck`, and on a `@ts-expect-error` without a reason (`// @ts-expect-error: why`). Do not use `!` non-null assertions, and do not use `as` on external data; the only `as` casts are the ones listed under "Typing conventions in support/", plus `asUntypedArgs` in `unit/55_cli_matcher.test.ts` (deliberate: untyped hostile input fed to the runtime matcher). Review enforces both.
- **Agents.** `agentDefinition(root, name, spec)` writes `AGENT.md` and `tools/*.json` under an `AbsDir` and returns the matching `AgentDefinition`. Valid configs use `satisfies WriteTemplateConfig` / `CliConfigInput`; deliberately broken content goes through `invalidJson(...)` or `rawToolFiles` so the intent is visible at the call site.
- **Dispatching.** `makeDispatchEnv(prefix, options?)` (fake-pi paths, branded `LogPath`/`CapturePath`) plus `dispatchOnce(env, params, ctxOptions?, { signal, onUpdate }?)` runs one `subagent` call and returns `{ out, text, details, argvs, notices }`. For a session-level test use `openSession`/`loadExtension` from `dispatch-harness.ts` and `makeFakeCtx` from `unit-harness.ts`. `withEnv` sets `PI_SUBAGENT_*` / `PI_CODING_AGENT_DIR` around it.
- **Fake-pi scripts.** Build them with `messageScript(...)` and the `ev` builders (`ev.messageEnd("done")`, `ev.toolStart(...)`); use raw string chunks only for byte-level cases (split UTF-8, invalid JSON, no trailing newline).
- **Parsing output.** Never `JSON.parse(x) as T`. Use `parsePiEvents` / `toolEnds` / `eventsOfType` / `notifications` (events.ts), `parseSubagentDetails`, `parseFakePiCapture`, `parsePidRecord`. These validate and throw with the offending path.
- **Brand types.** `AbsDir` (from `mkTmpDir()` or `asAbsDir(p)`, which asserts an absolute path), `LogPath`, `CapturePath` (only `makeDispatchEnv` produces them), `SrcAbsPath` (the brand, built by `SRC()`); `SrcPath` is the union of the relative `SRC_FILES` values, not a brand.
- **Indexed reads.** Read `arr[i]` through `at(arr, i)` (or `assert.ok(x)` to narrow). Read fields of index-signature records (`envPins`, `toolProvenance`) with bracket access: `r.envPins["PI_X"]`. `noUncheckedIndexedAccess`, `noPropertyAccessFromIndexSignature` and `exactOptionalPropertyTypes` are NOT enabled in `tests/tsconfig.json` (S0 dropped them: 69 / 43 / 34 errors in the extension sources), so these two are conventions, not compiler checks.
- **Importing the code under test.** Static `import` only for modules not listed under "Modules that must be imported lazily". Listed modules (`dispatch.ts`, `host/subagent-tool.ts`, `index.ts`) and fresh-copy cases go through `importSrc<typeof import("../../extensions/subagent/x.ts")>(SRC_FILES.X, "?query")` after the env is set. Add new source paths to `SRC_FILES` in `support/src.ts`.
- **Test names and assertion messages** are quoted by the coverage maps above; do not rename them casually.

### Which scripts stay JavaScript

- Strings run by `node -e` / `--input-type=module` (`lifecycle-scripts.ts` bodies, `SCRIPTS`/`PRELUDE` in `cli-fixtures.ts`, probes written by `live.ts`, ad-hoc `*.mjs` written into temp dirs): runtime JS source, not repo modules; type stripping does not apply to `-e` input. The generator functions are typed, the text is not.
- `tests/fixtures/*.mjs` (`fake-pi.mjs`, `bug8_probe.mjs`, `agent_dir_throws_probe.mjs`, `p3_*_ext.mjs`, `templates/fixture-tool.mjs`): spawned by path (only `.js`/`.mjs`/`.cjs` get `process.execPath <file>`; see "The fake-pi seam"), loaded by pi, or resolved by the template registry. They are checked with `// @ts-check` plus JSDoc (`allowJs`/`checkJs` in `tests/tsconfig.json`).

### Running

```sh
node tests/support/setup-unit-test-deps.ts   # once per fresh install
npm run typecheck                            # 0 errors expected (extensions + tests)
npm run typecheck:tests                      # tests only
env $(env | sed -n -e '/^PI_SUBAGENT_PI_BIN=/d' -e 's/^\(PI_SUBAGENT_[A-Z_]*\)=.*/-u \1/p') npm run test:unit
env $(env | sed -n -e '/^PI_SUBAGENT_PI_BIN=/d' -e 's/^\(PI_SUBAGENT_[A-Z_]*\)=.*/-u \1/p') npm run test:lifecycle
env $(env | sed -n -e '/^PI_SUBAGENT_PI_BIN=/d' -e 's/^\(PI_SUBAGENT_[A-Z_]*\)=.*/-u \1/p') npm run test:live   # needs real pi, credentials for most
```
