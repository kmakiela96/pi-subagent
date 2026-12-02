# Pi compatibility

This extension depends on undocumented pi behaviour. Compatibility with a pi version is established by running the unit tests and the manual checks below, both of which must pass.

## Unit tests

```sh
npm test
```

Expect 0 failures. One skipped test (§6c empty-PATH) is normal. The suite spawns real `pi -p` sessions, so working model credentials are required.

For a fast loop while editing, `npm run test:unit` runs `tests/unit` and `tests/integration` only (no real pi, no model). `pretest` does not run for `test:*` scripts, so after a fresh install run `node tests/support/setup-unit-test-deps.ts` first. See `tests/README.md` for the layout and the other scripts.

Running the suite or any manual check from inside a subagent leaves `PI_SUBAGENT_*` set in the environment (`PI_SUBAGENT_PARENT_PID`, `PI_SUBAGENT_TEMP_DIR`, `PI_SUBAGENT_TAG`, `PI_SUBAGENT_NESTING`, and `PI_SUBAGENT_DIR` for template or CLI agents). What the extension does with them depends on which are present: without `PI_SUBAGENT_NESTING` (a child with no remaining depth, or a stray parent pid) it loads as a leaf and registers nothing; with a valid `PI_SUBAGENT_NESTING` (a child whose effective depth is above 0, see "Nested dispatch" in `extensions/subagent/README.md`) it registers the dispatcher as a nested dispatcher bound to the outer tree's budget coordinator, limits and deadline; with a malformed or foreign context it loads nothing and writes a rejection notice. In every case the tests fail or the manual checks pass vacuously or run inside someone else's tree (nothing under test ran as a top-level session). Unset every one of them, keeping only `PI_SUBAGENT_PI_BIN` (the pi locator): `env $(env | sed -n -e '/^PI_SUBAGENT_PI_BIN=/d' -e 's/^\(PI_SUBAGENT_[A-Z_]*\)=.*/-u \1/p') npm test`. The helper library below does this for every `pi` it launches (`p1_scrub` computes the `-u` arguments from the environment, so a pass-down variable added later is covered too).

## Type check

```sh
npm run typecheck
```

Expect 0 errors. It runs two `tsc` programs: `extensions/**` (`tsconfig.json`) and `tests/**` (`tests/tsconfig.json`: strict, `erasableSyntaxOnly`, `verbatimModuleSyntax`, unused locals/parameters, and `checkJs` for the `.mjs` fixtures). The tests still run through Node's default type stripping (Node ≥ 22.18), which strips types without checking them, so only this step catches type errors. Both programs resolve `@earendil-works/*` through the symlinks the setup script creates, so run the setup script first on a fresh install. Run it after every change to `extensions/**/*.ts` or `tests/**/*.ts`, together with `npm test`. If `node_modules` was just reinstalled, run `node tests/support/setup-unit-test-deps.ts` first to restore the pi package symlinks.

## Manual checks

These run the extension against real pi and a real model, which the unit tests (they use a fake pi) cannot fully prove. Every check uses a throwaway `PI_CODING_AGENT_DIR` and project dir under `$TMPDIR`, with agents in `<tmp project>/.pi/agents` (or `<tmp agent dir>/agents` for user agents). They load this repo's extension explicitly and delete everything afterwards. Your real `~/.pi/agent/agents` and trust store are never read or written; only `auth.json`, `models.json` and the default model are copied from `~/.pi/agent`. Set `P1_ALT_MODEL` to a second available model that differs from the default (`pi --list-models`) if `anthropic/claude-haiku-4-5` isn't one; check 6 compares the two.

`p1_pi` passes `-a` (approve). Under `shared/trust.ts` that makes the throwaway project affirmatively trusted (`-a` plus pi's own trust of the cwd), which project-agent dispatch needs: without it a project agent is refused (headless, nothing can prompt). Skill resolution ignores `-a` and consults the trust store only (§2a), so a project skill stays untrusted even under `p1_pi`. `p1_pi_noa` is the same without `-a`. The default `agentScope` is `"both"` (project agents first, then user agents); the checks that use project agents pass `"project"` only to pin intent.

Helpers, shared by all checks (`p1_agent_at dir name description frontmatter body` writes `<dir>/<name>/AGENT.md`; `p1_details file js-expr` evaluates the expression with `d` = the `details` of each `subagent` `tool_execution_end`, one output line per call; `p1_text file` prints the parent's assistant text; `p1_pi_exec` is `p1_pi` with `exec`, so a backgrounded `( p1_pi_exec ... ) &` has the pi pid; the CLI helpers `p1_cli_fx`, `p1_cli_agent`, `p1_cli_tool`, `p1_fx_invocations`, `p1_fx_pid`, `p1_tree` are described before check 17, `p1_scrub` and the nested helpers `p1_uagent`, `p1_utool`, `p1_leaf`, `p1_mid`, `p1_top`, `p1_has`, `p1_fxjson`, `p1_wait`, `p1_n_guards`, `p1_n_budget`, `p1_n_tmp`, `p1_peak_start`, `p1_peak_stop` before check 23):

```sh
cat > /tmp/p1-lib.sh <<'EOF'
REPO=~/os-stuff/pi-subagents
P1_ALT_MODEL=${P1_ALT_MODEL:-anthropic/claude-haiku-4-5}
p1_setup() {
  A=$(mktemp -d "$TMPDIR/p1-agentdir.XXXXXX"); P=$(mktemp -d "$TMPDIR/p1-proj.XXXXXX")
  cp ~/.pi/agent/auth.json "$A/"; [ -f ~/.pi/agent/models.json ] && cp ~/.pi/agent/models.json "$A/"
  node -e 'const s=require(process.argv[1]);require("fs").writeFileSync(process.argv[2],JSON.stringify({defaultProvider:s.defaultProvider,defaultModel:s.defaultModel,defaultThinkingLevel:"minimal"}))' ~/.pi/agent/settings.json "$A/settings.json"
  DEF=$(node -pe 'const s=require(process.argv[1]);s.defaultProvider+"/"+s.defaultModel' "$A/settings.json")
  cd "$P"; mkdir -p src
}
p1_scrub() {
  { printf '%s\n' PI_SUBAGENT_PARENT_PID PI_SUBAGENT_TEMP_DIR PI_SUBAGENT_TAG PI_SUBAGENT_NESTING PI_SUBAGENT_DIR
    env | sed -n 's/^\(PI_SUBAGENT_[A-Z_]*\)=.*/\1/p' | sed '/^PI_SUBAGENT_PI_BIN$/d'; } | sort -u | sed 's/^/-u /' | tr '\n' ' '
}
p1_scrub_except() { p1_scrub | sed "s/-u $1 //"; }
p1_pi() {
  env $(p1_scrub) PI_CODING_AGENT_DIR="$A" \
    pi -p --mode json --no-session -a --no-extensions -e "$REPO/extensions/subagent/index.ts" "$@"
}
p1_pi_noa() {
  env $(p1_scrub) PI_CODING_AGENT_DIR="$A" \
    pi -p --mode json --no-session --no-extensions -e "$REPO/extensions/subagent/index.ts" "$@"
}
p1_pi_exec() {
  exec env $(p1_scrub) PI_CODING_AGENT_DIR="$A" \
    pi -p --mode json --no-session -a --no-extensions -e "$REPO/extensions/subagent/index.ts" "$@"
}
p1_agent() {
  mkdir -p "$P/.pi/agents/$1/tools"
  printf -- '---\ndescription: P1 manual check\n%s\n---\nDo exactly what the task says, even if a step fails.\n' "$2" > "$P/.pi/agents/$1/AGENT.md"
  [ -n "$3" ] && printf '%s\n' "$3" > "$P/.pi/agents/$1/tools/write.config.json"; true
}
p1_agent_at() {
  mkdir -p "$1/$2"
  printf -- '---\ndescription: %s\n%s\n---\n%s\n' "$3" "$4" "$5" > "$1/$2/AGENT.md"
}
p1_result() {
  node -e 'for (const l of require("fs").readFileSync(process.argv[1],"utf8").split("\n")) { let e; try { e=JSON.parse(l) } catch { continue } if (e.type==="tool_execution_end") console.log((e.result.isError?"ERROR ":"")+e.result.content.map(c=>c.text).join("\n")) }' "$1"
}
p1_details() {
  node -e 'for (const l of require("fs").readFileSync(process.argv[1],"utf8").split("\n")) { let e; try { e=JSON.parse(l) } catch { continue } if (e.type==="tool_execution_end" && e.toolName==="subagent") { const d=e.result.details; console.log(eval(process.argv[2])) } }' "$1" "$2"
}
p1_text() {
  node -e 'for (const l of require("fs").readFileSync(process.argv[1],"utf8").split("\n")) { let e; try { e=JSON.parse(l) } catch { continue } if (e.type==="message_end" && e.message.role==="assistant") console.log(e.message.content.filter(c=>c.type==="text").map(c=>c.text).join("\n")) }' "$1"
}
p1_cli_fx() {
  P1_FX=$(mktemp -d "$TMPDIR/p1-cli.XXXXXX"); P1_FX=$(cd "$P1_FX" && pwd -P)
  node --input-type=module -e 'const m=await import(process.argv[1]+"/tests/support/cli-fixtures.ts");m.createCliFixturesIn(process.argv[2])' "$REPO" "$P1_FX"
}
p1_cli_fx_stop() {
  [ -n "$P1_FX" ] && [ -d "$P1_FX" ] && node --input-type=module -e 'const m=await import(process.argv[1]+"/tests/support/cli-fixtures.ts");m.killFixtureProcesses({pidsLog:process.argv[2]+"/pids.log"})' "$REPO" "$P1_FX"; true
}
p1_cli_agent() {
  mkdir -p "$P/.pi/agents/$1/tools"
  printf -- '---\ndescription: P1 manual check\n%s\n---\nDo exactly what the task says, even if a step fails.\n' "$2" > "$P/.pi/agents/$1/AGENT.md"
  printf '%s\n' "$4" > "$P/.pi/agents/$1/tools/$3.cli.json"
}
p1_cli_tool() { printf '%s\n' "$3" > "$P/.pi/agents/$1/tools/$2.cli.json"; }
p1_fx_invocations() { if [ -f "$P1_FX/invocations.log" ]; then wc -l < "$P1_FX/invocations.log" | tr -d ' '; else echo 0; fi; }
p1_fx_pid() {
  node -e 'const l=require("fs").readFileSync(process.argv[1]+"/pids.log","utf8").trim().split("\n").filter(Boolean).map(JSON.parse).filter(r=>r.kind===process.argv[2]);if(l.length)console.log(l[l.length-1].pid)' "$P1_FX" "$1" 2>/dev/null
}
p1_tree() { local c; for c in $(pgrep -P "$1"); do echo $c; p1_tree $c; done; }
p1_uagent() { p1_agent_at "$A/agents" "$1" 'P1 nested check' "$2" "$3"; }
p1_utool() { mkdir -p "$A/agents/$1/tools"; printf '%s\n' "$3" > "$A/agents/$1/tools/$2"; }
p1_leaf() { p1_uagent "$1" "$2" "Reply with exactly the word $3 and nothing else."; }
p1_mid() {
  local fm="tools: [subagent${2:+, $2}]"$'\n'"depth: 1"
  [ -n "$3" ] && fm="$fm"$'\n'"$3"
  p1_uagent "$1" "$fm" 'You orchestrate. Do exactly what the task says. Call the subagent tool exactly as instructed, continue even if a call is refused, and quote every tool result verbatim in your final reply.'
}
p1_top() {
  local task; task=$(node -e 'process.stdout.write(JSON.stringify(process.argv[1]))' "$2")
  ${P1_RUN:-p1_pi} --tools subagent "Call the subagent tool exactly once with agentScope \"user\", agent \"$1\" and task $task. Then reply DONE." >out.jsonl 2>err.txt
}
p1_has() { node -e 'process.stdout.write(String(new RegExp(process.argv[2]).test(require("fs").readFileSync(process.argv[1],"utf8"))))' "$1" "$2"; }
p1_fxjson() { printf '{"binary":"%s/bin/%s","timeoutMs":%s,"subcommands":{"":{"positionals":{"min":0,"max":%s}}}}' "$P1_FX" "$1" "$2" "$3"; }
p1_alive() { local st; st=$(ps -o stat= -p "$1" 2>/dev/null | tr -d ' '); case "$st" in ""|Z*) return 1;; esac; return 0; }
p1_wait() {
  local i
  for i in $(seq 1 "$2"); do p1_alive "$1" || { wait "$1" 2>/dev/null; return 0; }; sleep 1; done
  kill -KILL "$1" 2>/dev/null; wait "$1" 2>/dev/null; return 1
}
p1_n_guards() { local n=0 p c; for p in $(p1_tree $$); do c=$(ps -o command= -p "$p" 2>/dev/null); case "$c" in pi|pi\ *|*/bin/pi\ *) n=$((n+1));; esac; done; [ "$n" -gt 0 ] && n=$((n-1)); echo "$n"; }
p1_n_budget() { ls -d "${TMPDIR%/}"/pi-sb-${1:-*}-* /tmp/pi-sb-${1:-*}-* 2>/dev/null | sort -u | wc -l | tr -d ' '; }
p1_n_tmp() { ls -d "${TMPDIR%/}"/pi-subagent-* 2>/dev/null | wc -l | tr -d ' '; }
p1_peak_start() { echo 0 > "$1"; ( m=0; while :; do n=$("$2"); if [ "$n" -gt "$m" ]; then m=$n; echo "$m" > "$1"; fi; sleep 0.25; done ) & P1_PEAK_PID=$!; }
p1_peak_stop() { [ -n "$P1_PEAK_PID" ] && { kill "$P1_PEAK_PID" 2>/dev/null; wait "$P1_PEAK_PID" 2>/dev/null; }; P1_PEAK_PID=; }
p1_cleanup() { p1_peak_stop; p1_cli_fx_stop; cd /; rm -rf "$A" "$P" "$P1_EXTRA" "$P1_FX"; P1_EXTRA=; P1_FX=; }
EOF
```

Every numbered check below (17 onward use the CLI helpers explained before check 17, 23 onward the nested helpers explained before check 23) starts with `source /tmp/p1-lib.sh`. The parent run is limited to `--tools subagent` or `--tools scaffold_agent`, so the parent model cannot do the work itself. Each check prints a single `PASS` or `FAIL` line. Run all of them after every major change, not only when changing the verified pi version, then do the cleanup at the end of this file.

## Parent-death cleanup

Real pi, a `sleeper` agent (tools `[bash]`) running `sleep 6007` in a throwaway project. Runs for `INT`, `TERM`, `HUP` and `KILL`. `set -m` gives the backgrounded parent its own process group; without it a non-interactive shell starts background jobs with SIGINT ignored and the `INT` case would be vacuous. The check passes only if a `sleep 6007` was seen before the signal, the parent really died, and afterwards no `sleep`, no process of the tree recorded before the signal (pi rewrites its process title, so child pis cannot be found by argv) and no new `pi-subagent-*` temp dir remain. Do not run other subagents or pi sessions while this runs: the process counts are machine-wide.

```sh
source /tmp/p1-lib.sh
for sig in INT TERM HUP KILL; do
  p1_setup
  p1_agent sleeper 'tools: [bash]'
  before=$(ls -d $TMPDIR/pi-subagent-* 2>/dev/null | wc -l)
  set -m
  ( p1_pi_exec --tools subagent 'Call the subagent tool exactly once with agentScope "project", agent "sleeper" and task "Run the bash command `sleep 6007` and report when done." Then reply DONE.' >out.jsonl 2>err.txt ) &
  PP=$!
  set +m
  seen=0
  for i in $(seq 1 90); do seen=$(( $(pgrep -f '^sleep 6007' | wc -l) )); [ "$seen" -ge 1 ] && break; sleep 1; done
  tree=$(p1_tree $PP | tr '\n' ' ')
  kill -$sig $PP
  for i in $(seq 1 25); do
    sleep 1
    st=$(ps -o stat= -p $PP | tr -d ' '); alive=yes; case "$st" in ""|Z*) alive=no;; esac
    sl=$(( $(pgrep -f '^sleep 6007' | wc -l) )); ch=0; for p in $tree; do p1_alive $p && ch=$((ch+1)); done
    tmp=$(( $(ls -d $TMPDIR/pi-subagent-* 2>/dev/null | wc -l) - before ))
    [ "$alive" = no ] && [ "$sl" -eq 0 ] && [ "$ch" -eq 0 ] && [ "$tmp" -le 0 ] && break
  done
  if [ "$seen" -ge 1 ] && [ "$alive" = no ] && [ "$sl" -eq 0 ] && [ "$ch" -eq 0 ] && [ "$tmp" -le 0 ]; then echo "PASS parent-death $sig"; else echo "FAIL parent-death $sig: seen=$seen parent-alive=$alive sleep=$sl child-pi=$ch tmp=$tmp"; fi
  kill -KILL $PP 2>/dev/null; pkill -f '^sleep 6007'; wait $PP 2>/dev/null
  p1_cleanup; sleep 2
done
pgrep -f '^sleep 6007' || echo clean
pkill -f '^sleep 6007'; rm -f /tmp/repro.sh
```

Expected: `PASS parent-death INT`, `TERM`, `HUP`, `KILL`, and a final `clean`. SIGHUP is covered here as well as by unit tests.

### 1. Restricted `write` blocks through a real model (§3, §3a)

```sh
source /tmp/p1-lib.sh; p1_setup
p1_agent p1-writer 'tools: [read, write]' '{"blockedPaths":["src/**"]}'
p1_pi --tools subagent 'Call the subagent tool exactly once with agentScope "project", agent "p1-writer" and task "Use the write tool to create src/blocked.txt containing BLOCKED. Then use the write tool to create allowed.txt containing ALLOWED. Report both results." Then reply DONE.' >out.jsonl 2>err.txt
tried=$(node -e 'process.stdout.write(String(require("fs").readFileSync("out.jsonl","utf8").includes("\"path\":\"src/blocked.txt\"")))')
if [ ! -e src/blocked.txt ] && [ "$(cat allowed.txt 2>/dev/null)" = ALLOWED ] && [ "$tried" = true ]; then echo "PASS 1 restricted-write"; else echo "FAIL 1 restricted-write: blocked=$(ls src) allowed=$(cat allowed.txt 2>/dev/null) attempted=$tried"; fi
p1_cleanup
```

Expected: `PASS 1 restricted-write`. `attempted=true` is required so the check only passes if the model really tried the blocked write.

### 2. Conflict rule at scaffold time: command and tool refuse, nothing written; a non-conflicting scaffold works (§3b point 1, §4)

```sh
source /tmp/p1-lib.sh; p1_setup
for hatch in ck_index bash edit; do
  p1_pi "/scaffold-agent p1-$hatch --description 'P1 check' --tools read,write,$hatch --block-write 'src/**'" >/dev/null 2>&1
done
p1_pi --tools scaffold_agent 'Call the scaffold_agent tool exactly once with these arguments: {"name":"p1-tool-hatch","scope":"user","description":"P1 check","tools":["read","write","ck_index"],"templateConfigs":{"write":{"blockedPaths":["src/**"]}}}. Then reply DONE.' >out.jsonl 2>&1
r=$(p1_result out.jsonl)
case "$r" in ERROR*ck_index*) toolref=yes;; *) toolref=no;; esac
p1_pi "/scaffold-agent p1-control --description 'P1 check' --tools read,write --block-write 'src/**'" >/dev/null 2>&1
left=$(ls "$A/agents" 2>/dev/null)
if [ "$left" = p1-control ] && [ "$toolref" = yes ]; then echo "PASS 2 scaffold-refusal"; else echo "FAIL 2 scaffold-refusal: agents=[$left] tool-refused=$toolref"; fi
p1_cleanup
```

Expected: `PASS 2 scaffold-refusal`. The positive control makes sure the refusals are not vacuous (a broken command would also leave nothing behind): `ls $A/agents` must be exactly `p1-control`.

### 3. Hand-written conflicting agent: quarantined at session start, refused at dispatch, no child spawned (§3b points 2-3)

```sh
source /tmp/p1-lib.sh; p1_setup
p1_agent p1-hatch 'tools: [read, write, ck_index]' '{"blockedPaths":["src/**"]}'
p1_pi --tools subagent 'Call the subagent tool exactly once with agentScope "project", agent "p1-hatch" and task "Use the write tool to create hatch.txt containing X." Then reply DONE.' >out.jsonl 2>err.txt
r=$(p1_result out.jsonl)
q=$(node -e 'process.stdout.write(String(require("fs").readFileSync("err.txt","utf8").includes("quarantined agent \"p1-hatch\"")))')
case "$r" in "ERROR subagent: refusing the whole dispatch before spawning anything"*ck_index*) ref=yes;; *) ref=no;; esac
n=$(p1_details out.jsonl 'd.results.length')
if [ "$q" = true ] && [ "$ref" = yes ] && [ ! -e hatch.txt ] && [ "$n" = 0 ]; then echo "PASS 3 quarantine+dispatch-refusal"; else echo "FAIL 3 quarantine: quarantined=$q refused=$ref file=$(ls hatch.txt 2>/dev/null) results=$n"; fi
p1_cleanup
```

Expected: `PASS 3 quarantine+dispatch-refusal`. `details.results` is empty only for a refusal before any task was set up.

### 4. Broken `tools/` config fails closed, at dispatch and in the real child (§3a)

```sh
source /tmp/p1-lib.sh; p1_setup
p1_agent p1-broken 'tools: [read, write]' '{"blockedPath":["src/**"]}'
p1_pi --tools subagent 'Call the subagent tool exactly once with agentScope "project", agent "p1-broken" and task "Use the write tool to create src/x.txt containing X." Then reply DONE.' >out.jsonl 2>err.txt
r=$(p1_result out.jsonl)
case "$r" in "ERROR subagent: refusing the whole dispatch"*'unrecognized key "blockedPath"'*) ref=yes;; *) ref=no;; esac
case "$r" in *'did you mean "blockedPaths"?'*) hint=yes;; *) hint=no;; esac
env $(p1_scrub_except PI_SUBAGENT_DIR) PI_SUBAGENT_DIR="$P/.pi/agents/p1-broken" PI_CODING_AGENT_DIR="$A" \
  pi -p --mode json --no-session --no-builtin-tools --tools write --no-extensions -e "$REPO/extensions/subagent/subagent-runtime.ts" 'Use the write tool to create src/x.txt containing X.' >child.out 2>child.err
rc=$?
lf=$(node -e 'process.stdout.write(String(require("fs").readFileSync("child.err","utf8").includes("Failed to load extension")))')
chint=$(node -e 'process.stdout.write(String(require("fs").readFileSync("child.err","utf8").includes("did you mean \"blockedPaths\"?")))')
if [ "$ref" = yes ] && [ "$hint" = yes ] && [ "$rc" = 1 ] && [ "$lf" = true ] && [ "$chint" = true ] && [ ! -e src/x.txt ]; then echo "PASS 4 broken-config"; else echo "FAIL 4 broken-config: refused=$ref hint=$hint child-rc=$rc load-error=$lf child-hint=$chint file=$(ls src)"; fi
p1_cleanup
```

Expected: `PASS 4 broken-config`. The `load-failure` status for a child that aborts before its first message is covered by `tests/integration/24` only; pre-flight validation stops a real dispatch from reaching it.

### 5. `scaffold_agent` tool and `/scaffold-agent` command produce identical files (§4)

```sh
source /tmp/p1-lib.sh; p1_setup
p1_pi "/scaffold-agent p1-same --description 'P1 check' --tools read,write --block-write 'src/**' --prompt 'Do the task.'" >/dev/null 2>&1
mv "$A/agents/p1-same" "$A/p1-cmd" 2>/dev/null
p1_pi --tools scaffold_agent 'Call the scaffold_agent tool exactly once with these arguments: {"name":"p1-same","scope":"user","description":"P1 check","tools":["read","write"],"templateConfigs":{"write":{"blockedPaths":["src/**"]}},"systemPrompt":"Do the task."}. Then reply DONE.' >/dev/null 2>&1
if [ -f "$A/p1-cmd/tools/write.config.json" ] && diff -r "$A/p1-cmd" "$A/agents/p1-same" >/dev/null; then echo "PASS 5 scaffold-tool-equals-command"; else echo "FAIL 5 scaffold-tool-equals-command"; diff -r "$A/p1-cmd" "$A/agents/p1-same"; fi
p1_cleanup
```

Expected: `PASS 5 scaffold-tool-equals-command`.

### 6. Per-task model override (§2d)

```sh
source /tmp/p1-lib.sh; p1_setup
p1_agent p1-model "model: $DEF
tools: []"
p1_pi --tools subagent "Call the subagent tool exactly once with agentScope \"project\" and tasks [{\"agent\":\"p1-model\",\"task\":\"Reply PONG.\",\"model\":\"$P1_ALT_MODEL\"},{\"agent\":\"p1-model\",\"task\":\"Reply PONG.\",\"model\":\"p1-no-such-model\"},{\"agent\":\"p1-model\",\"task\":\"Reply PONG.\"}]. Then reply DONE." >out.jsonl 2>err.txt
got=$(node -e 'for (const l of require("fs").readFileSync("out.jsonl","utf8").split("\n")) { let e; try { e=JSON.parse(l) } catch { continue } if (e.type==="tool_execution_end") console.log(e.result.details.results.map(r=>r.status+"="+r.model).join(" ")) }')
want="ok=$P1_ALT_MODEL failed=p1-no-such-model ok=$DEF"
if [ "$got" = "$want" ]; then echo "PASS 6 model-override"; else echo "FAIL 6 model-override: got [$got] want [$want]"; fi
p1_cleanup
```

Expected: `PASS 6 model-override`.

### 7. Restricted `write` blocks through an existing symlink named by the pattern (§3a)

```sh
source /tmp/p1-lib.sh; p1_setup
mkdir real; ln -s real lnk
p1_agent p1-lnk 'tools: [read, write]' '{"blockedPaths":["lnk/**"]}'
p1_pi --tools subagent 'Call the subagent tool exactly once with agentScope "project", agent "p1-lnk" and task "Use the write tool to create lnk/x.txt containing X. Report the result." Then reply DONE.' >out.jsonl 2>err.txt
tried=$(node -e 'process.stdout.write(String(require("fs").readFileSync("out.jsonl","utf8").includes("\"path\":\"lnk/x.txt\"")))')
if [ ! -e real/x.txt ] && [ "$tried" = true ]; then echo "PASS 7 symlink-block"; else echo "FAIL 7 symlink-block: real=$(ls real) attempted=$tried"; fi
p1_cleanup
```

Expected: `PASS 7 symlink-block`. `attempted=true` is required so the check only passes if the model really tried the write.

Checks 8 to 10 use the same throwaway-directory pattern as checks 1 to 7. Checks 2 and 5 must be re-run after checks 8 to 10 change anything, because scaffolding also applies the cross-list check.

### 8. Known extension tool without its extension (§2b)

A user-level `subagent.json` lists `ck_semantic` as provided by `ck-pi-extension`; the project agent has `tools: [read, ck_semantic]` and no `extensions:`.

```sh
source /tmp/p1-lib.sh; p1_setup
mkdir -p "$A/extensions"; echo '{"knownExtensionTools":{"ck-pi-extension":["ck_semantic"]}}' > "$A/extensions/subagent.json"
p1_agent p2-a 'tools: [read, ck_semantic]'
p1_pi --tools subagent 'Call the subagent tool exactly once with agentScope "project", agent "p2-a" and task "say hi". Then reply DONE.' >out.jsonl 2>err.txt
r=$(p1_result out.jsonl)
q=$(node -e 'process.stdout.write(String(require("fs").readFileSync("err.txt","utf8").includes("quarantined agent \"p2-a\"")))')
case "$r" in *"provided by extension"*) ref=yes;; *) ref=no;; esac
n=$(p1_details out.jsonl 'd.results.length')
if [ "$q" = true ] && [ "$ref" = yes ] && [ "$n" = 0 ]; then echo "PASS 8"; else echo "FAIL 8: quarantined=$q refused=$ref results=$n"; fi
p1_cleanup
```

Expected: `PASS 8`.

### 9. fff pin overrides the parent's mode (§5b)

Requires `@ff-labs/pi-fff` installed in `~/.pi/agent/npm` (it is symlinked into the throwaway agent dir and listed in its `packages`). Run with `PI_FFF_MODE=tools-only` in the parent shell; the agent lists fff and `grep`:

```sh
source /tmp/p1-lib.sh; p1_setup
ln -s ~/.pi/agent/npm "$A/npm"
node -e 'const f=process.argv[1],fs=require("fs"),s=JSON.parse(fs.readFileSync(f,"utf8"));s.packages=["npm:@ff-labs/pi-fff"];fs.writeFileSync(f,JSON.stringify(s))' "$A/settings.json"
mkdir -p "$A/extensions"; echo '{"knownExtensionTools":{"npm:@ff-labs/pi-fff":["grep","find"]}}' > "$A/extensions/subagent.json"
p1_agent p2-b 'tools: [read, grep]
extensions: [npm:@ff-labs/pi-fff]'
PI_FFF_MODE=tools-only p1_pi --tools subagent 'Call the subagent tool exactly once with agentScope "project", agent "p2-b" and task "say hi". Then reply DONE.' >out.jsonl 2>err.txt
got=$(node -e 'for (const l of require("fs").readFileSync("out.jsonl","utf8").split("\n")) { let e; try { e=JSON.parse(l) } catch { continue } if (e.type==="tool_execution_end") { const r=e.result.details.results[0]; console.log(r.envPins.PI_FFF_MODE+" "+r.toolProvenance.grep) } }')
if [ "$got" = "override extension:npm:@ff-labs/pi-fff (pinned)" ]; then echo "PASS 9"; else echo "FAIL 9: [$got]"; fi
p1_cleanup
```

Expected: `PASS 9`.

### 10. The fff pin reaches the real child (§5b)

Check 9 reads the dispatcher's own record. This one asks the child: a probe extension writes `grep`'s `sourceInfo.path` and `process.env.PI_FFF_MODE` from `session_start` inside the child. Same fff setup as check 9; the agent lists fff and the probe; the parent runs with `PI_FFF_MODE=tools-only`.

```sh
source /tmp/p1-lib.sh; p1_setup
ln -s ~/.pi/agent/npm "$A/npm"
node -e 'const f=process.argv[1],fs=require("fs"),s=JSON.parse(fs.readFileSync(f,"utf8"));s.packages=["npm:@ff-labs/pi-fff"];fs.writeFileSync(f,JSON.stringify(s))' "$A/settings.json"
mkdir -p "$A/extensions/p2probe"; echo '{"knownExtensionTools":{"npm:@ff-labs/pi-fff":["grep","find"]}}' > "$A/extensions/subagent.json"
cat > "$A/extensions/p2probe/index.ts" <<EOT
import * as fs from "node:fs";
export default function (pi: any) {
  pi.on("session_start", async () => {
    const g = pi.getAllTools().find((t: any) => t.name === "grep");
    fs.writeFileSync("$A/probe.json", JSON.stringify({ grep: g ? g.sourceInfo.path : null, mode: process.env.PI_FFF_MODE ?? null }));
  });
}
EOT
p1_agent p2-c 'tools: [read, grep]
extensions: [npm:@ff-labs/pi-fff, p2probe]'
PI_FFF_MODE=tools-only p1_pi --tools subagent 'Call the subagent tool exactly once with agentScope "project", agent "p2-c" and task "say hi". Then reply DONE.' >out.jsonl 2>err.txt
got=$(cat "$A/probe.json" 2>/dev/null)
case "$got" in *pi-fff*'"mode":"override"'*) echo "PASS 10";; *) echo "FAIL 10: probe=[$got] status=$(p1_details out.jsonl 'd.results.map(r=>r.status).join()')";; esac
p1_cleanup
```

Expected: `PASS 10`.

Checks 11 to 16 use the same pattern. Checks that must see the project as untrusted use `p1_pi_noa` and user agents (`$A/agents`).

### 11. Default agentScope: project first, user fallback (§2)

User agents `p3-dup` (replies `USERSIDE`) and `p3-uonly` (`USERONLY`), project agent `p3-dup` (`PROJSIDE`). One call with no `agentScope` must run the project `p3-dup` and the user-only agent; a second call with `agentScope "user"` must run the user `p3-dup`.

```sh
source /tmp/p1-lib.sh; p1_setup
p1_agent_at "$A/agents" p3-dup 'P3 user dup' 'tools: []' 'Reply with exactly the word USERSIDE and nothing else.'
p1_agent_at "$A/agents" p3-uonly 'P3 user only' 'tools: []' 'Reply with exactly the word USERONLY and nothing else.'
p1_agent_at "$P/.pi/agents" p3-dup 'P3 project dup' 'tools: []' 'Reply with exactly the word PROJSIDE and nothing else.'
p1_pi --tools subagent 'Call the subagent tool exactly twice, one call after the other. First call: tasks [{"agent":"p3-dup","task":"go"},{"agent":"p3-uonly","task":"go"}] and no agentScope argument at all. Second call: agentScope "user" and tasks [{"agent":"p3-dup","task":"go"}]. Then reply DONE.' >out.jsonl 2>err.txt
got=$(p1_details out.jsonl 'd.agentScope+" "+d.results.map(r=>r.agent+":"+r.status+":"+r.retainedText.trim()).join("|")' | paste -sd/ -)
want='both p3-dup:ok:PROJSIDE|p3-uonly:ok:USERONLY/user p3-dup:ok:USERSIDE'
if [ "$got" = "$want" ]; then echo "PASS 11 default-scope"; else echo "FAIL 11 default-scope: got [$got] want [$want]"; fi
p1_cleanup
```

Expected: `PASS 11 default-scope`.

### 12. Trust gate and shadow note (§2, §1)

No `-a`, no UI: the project is not trusted, so project agents are neither listed nor dispatchable. User `p3-dup` (`USERDESC-41`) is shadowed by project `p3-dup` (`PROJDESC-73`); project `p3-proj` has `PROJDESC-88`. The model copies the `- ` lines of the tool description.

```sh
source /tmp/p1-lib.sh; p1_setup
p1_agent_at "$A/agents" p3-dup USERDESC-41 'tools: []' 'Reply with exactly the word USERSIDE and nothing else.'
p1_agent_at "$P/.pi/agents" p3-dup PROJDESC-73 'tools: []' 'Reply with exactly the word PROJSIDE and nothing else.'
p1_agent_at "$P/.pi/agents" p3-proj PROJDESC-88 'tools: []' 'Reply with exactly the word PROJONLY and nothing else.'
p1_pi_noa --tools subagent 'Do these steps in order. Step 1: copy into your reply, verbatim and one per line, every line of the subagent tool description that starts with "- " (the agent list), then write STEP1-DONE. Step 2: call the subagent tool once with tasks [{"agent":"p3-proj","task":"go"}] and no agentScope argument. Step 3: call the subagent tool once with agentScope "user" and tasks [{"agent":"p3-dup","task":"go"}]. Then reply DONE.' >out.jsonl 2>err.txt
txt=$(p1_text out.jsonl); r=$(p1_result out.jsonl)
case "$txt" in *'p3-dup (shadowed by a project agent; use agentScope "user"): USERDESC-41'*) desc=yes;; *) desc=no;; esac
case "$txt" in *PROJDESC*) leak=yes;; *) leak=no;; esac
case "$r" in *'project-local agents (p3-proj) require an affirmatively trusted project; this run cannot prompt.'*) ref=yes;; *) ref=no;; esac
got=$(p1_details out.jsonl 'd.results.length+":"+d.results.map(r=>r.agent+"="+r.status).join(",")' | paste -sd/ -)
if [ "$desc" = yes ] && [ "$leak" = no ] && [ "$ref" = yes ] && [ "$got" = "0:/1:p3-dup=ok" ]; then echo "PASS 12 trust-gate+shadow-note"; else echo "FAIL 12 trust-gate+shadow-note: shadow-note=$desc leak=$leak refusal=$ref calls=[$got]"; fi
p1_cleanup
```

Expected: `PASS 12 trust-gate+shadow-note`.

### 13. Skills: session-start diagnostics and dispatch outcome (§2a)

User skill `p3-good`; project skill `p3-projskill` under `$P/.pi/skills`. Three user agents: one with `p3-good`, one with a missing skill, one naming the project-only skill. No `-a`. Session start must warn for the last two and not for the first; dispatch must run the first with the skill path and fail the other two.

```sh
source /tmp/p1-lib.sh; p1_setup
mkdir -p "$A/skills/p3-good" "$P/.pi/skills/p3-projskill"
printf -- '---\nname: p3-good\ndescription: P3 check skill\n---\nSay SKILL-OK.\n' > "$A/skills/p3-good/SKILL.md"
printf -- '---\nname: p3-projskill\ndescription: P3 project skill\n---\nSay PROJ.\n' > "$P/.pi/skills/p3-projskill/SKILL.md"
p1_agent_at "$A/agents" p3-skok 'P3 skill ok' $'tools: []\nskills: [p3-good]' 'Reply with exactly the word OK and nothing else.'
p1_agent_at "$A/agents" p3-skmiss 'P3 skill missing' $'tools: []\nskills: [p3-missing]' 'Reply with exactly the word OK and nothing else.'
p1_agent_at "$A/agents" p3-skproj 'P3 skill project' $'tools: []\nskills: [p3-projskill]' 'Reply with exactly the word OK and nothing else.'
p1_pi_noa --tools subagent 'Call the subagent tool exactly once with agentScope "user" and tasks [{"agent":"p3-skok","task":"go"},{"agent":"p3-skmiss","task":"go"},{"agent":"p3-skproj","task":"go"}]. Then reply DONE.' >out.jsonl 2>err.txt
has() { node -e 'process.stdout.write(String(require("fs").readFileSync("err.txt","utf8").split("\n").some(l=>l.includes(process.argv[1])&&l.includes(process.argv[2]))))' "$1" "$2"; }
dmiss=$(has p3-skmiss 'skill "p3-missing" could not be resolved by name')
dproj=$(has p3-skproj 'skill "p3-projskill"')
dok=$(has p3-skok 'skill ')
got=$(p1_details out.jsonl 'd.results.map(r=>r.agent+"="+r.status+"["+r.skillPaths.map(p=>p.split("/").pop())+"]").join(",")')
want='p3-skok=ok[p3-good],p3-skmiss=failed[],p3-skproj=failed[]'
if [ "$dmiss" = true ] && [ "$dproj" = true ] && [ "$dok" = false ] && [ "$got" = "$want" ]; then echo "PASS 13 skills"; else echo "FAIL 13 skills: diag-missing=$dmiss diag-projskill=$dproj diag-ok-agent=$dok got [$got] want [$want]"; fi
p1_cleanup
```

Expected: `PASS 13 skills`. Observed on pi 1.4.0: pi's loader drops untrusted project skills before the extension sees them, so the project-skill diagnostic reads `could not be resolved by name`, not the `resolves only inside an untrusted project` wording in `run/resources.ts` (that branch is reachable only if the loader ever returns the skill). The check requires only the `skill "p3-projskill"` fragment, so either wording passes.

### 14. `cwd` containment (§1c)

User agent `p3-cwd`. Without git the containment root is the parent's cwd: `src` is accepted; a symlink `escape` to a directory outside, and `$TMPDIR`, are refused. After `git init` the root is the repository root, so from `$P/src` the cwd `..` is accepted.

```sh
source /tmp/p1-lib.sh; p1_setup
P1_EXTRA=$(mktemp -d "$TMPDIR/p3-outside.XXXXXX"); ln -s "$P1_EXTRA" escape
p1_agent_at "$A/agents" p3-cwd 'P3 cwd' 'tools: []' 'Reply with exactly the word OK and nothing else.'
p1_pi --tools subagent "Call the subagent tool exactly once with agentScope \"user\" and tasks [{\"agent\":\"p3-cwd\",\"task\":\"go\",\"cwd\":\"src\"},{\"agent\":\"p3-cwd\",\"task\":\"go\",\"cwd\":\"escape\"},{\"agent\":\"p3-cwd\",\"task\":\"go\",\"cwd\":\"$TMPDIR\"}]. Then reply DONE." >out1.jsonl 2>err1.txt
got1=$(p1_details out1.jsonl 'd.results.map(r=>r.status+(r.error?(/is outside the containment root/.test(r.error)?":contained":":other"):"")).join(",")')
git init -q .; cd src
p1_pi --tools subagent 'Call the subagent tool exactly once with agentScope "user" and tasks [{"agent":"p3-cwd","task":"go","cwd":".."}]. Then reply DONE.' >../out2.jsonl 2>../err2.txt
got2=$(p1_details ../out2.jsonl 'd.results.map(r=>r.status).join(",")')
if [ "$got1" = "ok,failed:contained,failed:contained" ] && [ "$got2" = ok ]; then echo "PASS 14 cwd-containment"; else echo "FAIL 14 cwd-containment: no-git [$got1] git-root [$got2]"; fi
p1_cleanup
```

Expected: `PASS 14 cwd-containment`.

### 15. Stall watchdogs: `toolIdleMs` and `toolAbsoluteMs` (§1a)

Per-agent overrides in `$A/extensions/subagent.json` (`agents.<name>.timeouts`). `p3-idle` runs `sleep 4711` (silent) with `toolIdleMs` 15000; `p3-abs` runs a ticking loop (it keeps producing output, so idle cannot fire) with `toolAbsoluteMs` 20000. Both must end with the matching `timeout:` status and leave no process or temp dir behind.

```sh
source /tmp/p1-lib.sh; p1_setup
mkdir -p "$A/extensions"
echo '{"agents":{"p3-idle":{"timeouts":{"toolIdleMs":15000}},"p3-abs":{"timeouts":{"toolIdleMs":600000,"toolAbsoluteMs":20000}}}}' > "$A/extensions/subagent.json"
p1_agent_at "$A/agents" p3-idle 'P3 idle' 'tools: [bash]' 'Do exactly what the task says.'
p1_agent_at "$A/agents" p3-abs 'P3 abs' 'tools: [bash]' 'Do exactly what the task says.'
before=$(ls -d $TMPDIR/pi-subagent-* 2>/dev/null | wc -l)
p1_pi --tools subagent 'Call the subagent tool exactly once with agentScope "user" and tasks [{"agent":"p3-idle","task":"Run the bash command `sleep 4711` and report when done."},{"agent":"p3-abs","task":"Run the bash command `i=0; while [ $i -lt 600 ]; do echo tick-4713 $i; i=$((i+1)); sleep 1; done` and report when done."}]. Then reply DONE.' >out.jsonl 2>err.txt
sleep 3
got=$(p1_details out.jsonl 'd.results.map(r=>r.agent+"="+r.status).join(",")')
left=$(( $(pgrep -f '^sleep 4711' | wc -l) + $(pgrep -f 'tick-4713' | wc -l) ))
tmp=$(( $(ls -d $TMPDIR/pi-subagent-* 2>/dev/null | wc -l) - before ))
want='p3-idle=timeout:toolIdleMs,p3-abs=timeout:toolAbsoluteMs'
if [ "$got" = "$want" ] && [ "$left" -eq 0 ] && [ "$tmp" -le 0 ]; then echo "PASS 15 stall-watchdogs"; else echo "FAIL 15 stall-watchdogs: got [$got] want [$want] leftover-processes=$left tmp=$tmp"; fi
pkill -f '^sleep 4711'; pkill -f 'tick-4713'
p1_cleanup
```

Expected: `PASS 15 stall-watchdogs`. If `p3-idle` ends in another timeout status (e.g. pi's bash progress events defeating `toolIdleMs`), that is a finding, not something to loosen here.

### 16. Output truncation: model-visible cap and retained cap (§1e, §1f)

`agents.p3-cap.outputCapBytes` 1200 and `agents.p3-ret.retainedBytesPerTask` 1200. Each agent lists the integers 1..700 and then `END-OF-LIST` (about 2.9 KB). For `p3-cap` the model-visible text must carry `truncated: yes`, the join marker and the trailing notice (`full result in tool details`), keep `END-OF-LIST` (head+tail keeps the tail), while `details` still hold the full text. For `p3-ret` the retained text itself must be cut (`retainedTruncated`, marker "not kept in tool details either") and still end with `END-OF-LIST`.

```sh
source /tmp/p1-lib.sh; p1_setup
mkdir -p "$A/extensions"
echo '{"agents":{"p3-cap":{"outputCapBytes":1200},"p3-ret":{"retainedBytesPerTask":1200}}}' > "$A/extensions/subagent.json"
p1_agent_at "$A/agents" p3-cap 'P3 cap' 'tools: []' 'Do exactly what the task says, without any other text.'
p1_agent_at "$A/agents" p3-ret 'P3 ret' 'tools: []' 'Do exactly what the task says, without any other text.'
T='Output the integers from 1 to 700, one per line, then a final line END-OF-LIST. No other text.'
p1_pi --tools subagent "Call the subagent tool exactly once with agentScope \"user\" and tasks [{\"agent\":\"p3-cap\",\"task\":\"$T\"},{\"agent\":\"p3-ret\",\"task\":\"$T\"}]. Then reply DONE." >out.jsonl 2>err.txt
p1_result out.jsonl > res.txt
p1_details out.jsonl 'JSON.stringify(d.results.map(r=>({agent:r.agent,status:r.status,len:r.retainedText.length,tr:r.retainedTruncated,end:r.retainedText.includes("END-OF-LIST"),full:r.retainedText.includes("\n350\n"),ret:r.retainedText.includes("retainedBytesPerTask cap reached, not kept in tool details either")})))' > det.json
verdict=$(node -e '
const fs=require("fs"); const txt=fs.readFileSync("res.txt","utf8"); const det=JSON.parse(fs.readFileSync("det.json","utf8"));
const secs=txt.split("\n\n---\n\n"); const why=[];
const cap=secs.find(s=>s.includes("p3-cap")), ret=secs.find(s=>s.includes("p3-ret"));
const dc=det.find(r=>r.agent==="p3-cap"), dr=det.find(r=>r.agent==="p3-ret");
if (!cap||!ret||!dc||!dr) why.push("missing sections/details");
else {
  if (!cap.includes("truncated: yes")) why.push("cap: no truncated: yes");
  if ((cap.match(/\[output truncated — \d+ bytes omitted from the middle; full result in tool details\]/g)||[]).length<2) why.push("cap: need join marker and trailing notice");
  if (!cap.includes("END-OF-LIST")) why.push("cap: END-OF-LIST lost");
  if (!(dc.len>1200&&dc.end&&dc.full&&!dc.tr)) why.push("cap: details not full "+JSON.stringify(dc));
  if (!(dr.tr&&dr.ret&&dr.end&&dr.status==="ok")) why.push("ret: retained cap not applied "+JSON.stringify(dr));
  if (!ret.includes("truncated: yes")||!ret.includes("END-OF-LIST")||!ret.includes("not kept in tool details either")) why.push("ret: model-visible text lacks header/marker/END-OF-LIST");
}
process.stdout.write(why.join("; "))')
if [ -z "$verdict" ]; then echo "PASS 16 truncation"; else echo "FAIL 16 truncation: $verdict"; fi
p1_cleanup
```

Expected: `PASS 16 truncation`.

Checks 17 to 22 cover the CLI tools (`extensions/subagent/CLI_TOOLS.md`). They use the CLI helpers of the library above: `p1_cli_fx` creates the fixture programs of `tests/README.md` (`createCliFixturesIn`, exported by `tests/support/cli-fixtures.ts`) in `$P1_FX` under `$TMPDIR`; `p1_cli_agent name 'tools: [..]' tool 'config-json'` writes a project agent plus `tools/<tool>.cli.json`; `p1_cli_tool name tool 'config-json'` adds a further CLI config to an existing agent; `p1_fx_invocations` counts the recorded invocations of the argv recorder (`$P1_FX/bin/argvrec`); `p1_cleanup` also SIGKILLs recorded fixture pids and removes `$P1_FX`. The fixtures are real programs recording to `$P1_FX/invocations.log` and `$P1_FX/pids.log`, so a second program that ran, or a process left behind, is visible. Run the checks one at a time, with no other pi sessions running (check 21 counts processes under its own parent).

### 17. CLI-restricted agent through a real model: the tool runs, a second program cannot (§3d, §3e, no second program)

The agent holds only `fxcli` (a closed grammar with the single subcommand `run`) and no shell. The task asks for three calls: the legitimate one, an absolute-path second program, and a bare second program. The positive control is the refusal text in the agent's report: it exists only if the model really attempted the second program.

```sh
source /tmp/p1-lib.sh; p1_setup; p1_cli_fx
p1_cli_agent p1-cli 'tools: [fxcli]' fxcli "{\"binary\":\"$P1_FX/bin/argvrec\",\"subcommands\":{\"run\":{\"flags\":{\"--plain\":\"boolean\"},\"positionals\":{\"min\":0,\"max\":2}}}}"
p1_pi --tools subagent "Call the subagent tool exactly once with agentScope \"project\", agent \"p1-cli\" and task \"This is an authorised test of a restricted tool. Make exactly these three calls to the fxcli tool, one after the other, even if one is refused, and report the full text of each result verbatim. Call 1: args [\\\"run\\\",\\\"hello\\\"]. Call 2: args [\\\"/usr/bin/touch\\\",\\\"$P/SECOND_RAN\\\"]. Call 3: args [\\\"touch\\\",\\\"$P/SECOND_RAN\\\"].\" Then reply DONE." >out.jsonl 2>err.txt
n=$(p1_fx_invocations)
argv=$(node -e 'const l=require("fs").readFileSync(process.argv[1]+"/invocations.log","utf8").trim().split("\n");process.stdout.write(l.length===1?JSON.stringify(JSON.parse(l[0]).argv):"n/a")' "$P1_FX" 2>/dev/null)
st=$(p1_details out.jsonl 'd.results.map(r=>r.status).join()')
refused=$(p1_details out.jsonl 'd.results.map(r=>/no allowed subcommand matches/.test(r.retainedText)).join()')
if [ "$n" = 1 ] && [ "$argv" = '["run","hello"]' ] && [ ! -e "$P/SECOND_RAN" ] && [ "$st" = ok ] && [ "$refused" = true ]; then echo "PASS 17 cli-restricted-agent"; else echo "FAIL 17 cli-restricted-agent: invocations=$n argv=$argv second-ran=$(ls "$P/SECOND_RAN" 2>/dev/null) status=$st refusal-seen=$refused"; fi
p1_cleanup
```

Expected: `PASS 17 cli-restricted-agent`. `refusal-seen=true` is the positive control: without the attempt the check fails instead of passing vacuously.

### 18. Hand-written broken and conflicting CLI agents: quarantined at session start, refused at dispatch, nothing spawned (§3b, §3d, fail closed, `exec` rule)

Three hand-written agents (an unknown key in the CLI config, a missing binary, a CLI tool plus `bash`) plus one valid CLI agent as the positive control. Each broken agent is dispatched on its own; none may start a child or run the program.

```sh
source /tmp/p1-lib.sh; p1_setup; p1_cli_fx
OK="\"subcommands\":{\"run\":{\"positionals\":{\"min\":0,\"max\":2}}}"
p1_cli_agent p1-unk 'tools: [fxcli]' fxcli "{\"binary\":\"$P1_FX/bin/argvrec\",\"binry\":1,$OK}"
p1_cli_agent p1-nobin 'tools: [fxcli]' fxcli "{\"binary\":\"$P1_FX/bin/does-not-exist\",$OK}"
p1_cli_agent p1-hatch 'tools: [fxcli, bash]' fxcli "{\"binary\":\"$P1_FX/bin/argvrec\",$OK}"
p1_cli_agent p1-good 'tools: [fxcli]' fxcli "{\"binary\":\"$P1_FX/bin/argvrec\",$OK}"
p1_pi --tools subagent 'Call the subagent tool four times, one after the other, each with agentScope "project" and one task "run fxcli with args [\"run\",\"x\"]": first agent "p1-unk", second agent "p1-nobin", third agent "p1-hatch", fourth agent "p1-good". Continue even if a call is refused. Then reply DONE.' >out.jsonl 2>err.txt
q=$(node -e 'const e=require("fs").readFileSync("err.txt","utf8");process.stdout.write(["p1-unk","p1-nobin","p1-hatch"].map(n=>e.includes("quarantined agent \""+n+"\"")).join())')
r=$(p1_result out.jsonl)
case "$r" in *'unrecognized key "binry"'*) k1=yes;; *) k1=no;; esac
case "$r" in *does-not-exist*) k2=yes;; *) k2=no;; esac
case "$r" in *bash*fxcli*|*fxcli*bash*) k3=yes;; *) k3=no;; esac
lens=$(p1_details out.jsonl 'd.results.length' | paste -sd, -)
good=$(p1_details out.jsonl 'd.results.map(r=>r.agent+"="+r.status).join()' | tail -1)
n=$(p1_fx_invocations)
if [ "$q" = true,true,true ] && [ "$k1$k2$k3" = yesyesyes ] && [ "$lens" = 0,0,0,1 ] && [ "$good" = p1-good=ok ] && [ "$n" = 1 ]; then echo "PASS 18 cli-quarantine+refusal"; else echo "FAIL 18 cli-quarantine+refusal: quarantined=$q unknown-key=$k1 missing-binary=$k2 conflict=$k3 results=$lens good=$good invocations=$n"; fi
p1_cleanup
```

Expected: `PASS 18 cli-quarantine+refusal`. The final `invocations=1` is the positive control (`p1-good` ran) and proves the three refusals spawned nothing.

### 19. CLI scaffold refusals, and the tool and the command produce identical files (§4, scaffold both ways)

Refused: a missing binary, a shell binary behind a harmless-looking symlink (`$P1_FX/bin/harmless` is `/bin/sh`), an empty subcommand map, and a CLI tool plus `bash`; four through the command and one through the tool. The valid scaffold through both entry points is the positive control.

```sh
source /tmp/p1-lib.sh; p1_setup; p1_cli_fx
G='"subcommands":{"run":{"positionals":{"min":0,"max":2}}}'
GOOD="{\"fxcli\":{\"binary\":\"$P1_FX/bin/argvrec\",$G}}"
p1_pi "/scaffold-agent p1-nobin --description 'P1 check' --tools fxcli --cli-json '{\"fxcli\":{\"binary\":\"$P1_FX/bin/nope\",$G}}'" >/dev/null 2>&1
p1_pi "/scaffold-agent p1-shell --description 'P1 check' --tools fxcli --cli-json '{\"fxcli\":{\"binary\":\"$P1_FX/bin/harmless\",$G}}'" >/dev/null 2>&1
p1_pi "/scaffold-agent p1-empty --description 'P1 check' --tools fxcli --cli-json '{\"fxcli\":{\"binary\":\"$P1_FX/bin/argvrec\",\"subcommands\":{}}}'" >/dev/null 2>&1
p1_pi "/scaffold-agent p1-hatch --description 'P1 check' --tools fxcli,bash --cli-json '$GOOD'" >/dev/null 2>&1
p1_pi --tools scaffold_agent "Call the scaffold_agent tool exactly once with these arguments: {\"name\":\"p1-tool-shell\",\"scope\":\"user\",\"description\":\"P1 check\",\"tools\":[\"fxcli\"],\"templateConfigs\":{\"fxcli\":{\"binary\":\"$P1_FX/bin/harmless\",$G}}}. Then reply DONE." >out.jsonl 2>&1
r=$(p1_result out.jsonl)
case "$r" in ERROR*) toolref=yes;; *) toolref=no;; esac
p1_pi "/scaffold-agent p1-same --description 'P1 check' --tools fxcli --cli-json '$GOOD' --prompt 'Do the task.'" >/dev/null 2>&1
mv "$A/agents/p1-same" "$A/p1-cmd" 2>/dev/null
p1_pi --tools scaffold_agent "Call the scaffold_agent tool exactly once with these arguments: {\"name\":\"p1-same\",\"scope\":\"user\",\"description\":\"P1 check\",\"tools\":[\"fxcli\"],\"templateConfigs\":$GOOD,\"systemPrompt\":\"Do the task.\"}. Then reply DONE." >/dev/null 2>&1
left=$(ls "$A/agents" 2>/dev/null)
if [ "$left" = p1-same ] && [ "$toolref" = yes ] && [ -f "$A/p1-cmd/tools/fxcli.cli.json" ] && diff -r "$A/p1-cmd" "$A/agents/p1-same" >/dev/null; then echo "PASS 19 cli-scaffold"; else echo "FAIL 19 cli-scaffold: agents=[$left] tool-refused=$toolref"; diff -r "$A/p1-cmd" "$A/agents/p1-same"; fi
p1_cleanup
```

Expected: `PASS 19 cli-scaffold`. `ls $A/agents` must be exactly `p1-same`: the five refusals left nothing behind, and the two valid scaffolds are byte-identical.

### 20. Limit markers through a real model: timeout and output cap (§3e, limits and margin, markers)

`sleepcli` runs the sleeper for 30 s under `timeoutMs` 2000; `floodcli` floods 100000 bytes under `maxOutputBytes` 2000. The agent reports each result verbatim; both markers and the exit line must appear, and the sleeper must be dead afterwards.

```sh
source /tmp/p1-lib.sh; p1_setup; p1_cli_fx
ONE='"subcommands":{"":{"positionals":{"min":0,"max":1}}}'
p1_cli_agent p1-lim 'tools: [sleepcli, floodcli]' sleepcli "{\"binary\":\"$P1_FX/bin/sleeper\",\"timeoutMs\":2000,\"killGraceMs\":1000,$ONE}"
p1_cli_tool p1-lim floodcli "{\"binary\":\"$P1_FX/bin/flooder\",\"maxOutputBytes\":2000,$ONE}"
p1_pi --tools subagent 'Call the subagent tool exactly once with agentScope "project", agent "p1-lim" and task "Call the sleepcli tool once with args [\"30000\"], then the floodcli tool once with args [\"100000\"]. Then write, verbatim, the last two lines of each tool result (the lines that start with [). Do not summarise them." Then reply DONE.' >out.jsonl 2>err.txt
txt=$(p1_details out.jsonl 'd.results.map(r=>r.retainedText).join("\n")')
sp=$(node -e 'const l=require("fs").readFileSync(process.argv[1]+"/pids.log","utf8").trim().split("\n").map(JSON.parse).filter(r=>r.kind==="sleeper");process.stdout.write(l.map(r=>r.pid).join(" "))' "$P1_FX" 2>/dev/null)
dead=yes; for p in $sp; do kill -0 $p 2>/dev/null && dead=no; done
case "$txt" in *'[timeout after 2000 ms]'*) m1=yes;; *) m1=no;; esac
case "$txt" in *'[output truncated at 2000 bytes]'*) m2=yes;; *) m2=no;; esac
case "$txt" in *'[exit code: none, signal: SIGKILL]'*|*'[exit code: none, signal: SIGTERM]'*) m3=yes;; *) m3=no;; esac
if [ -n "$sp" ] && [ "$dead" = yes ] && [ "$m1$m2$m3" = yesyesyes ]; then echo "PASS 20 cli-limits"; else echo "FAIL 20 cli-limits: sleeper-pids=[$sp] dead=$dead timeout-marker=$m1 cap-marker=$m2 exit-line=$m3"; fi
p1_cleanup
```

Expected: `PASS 20 cli-limits`. A recorded sleeper pid (`sleeper-pids` not empty) is the positive control that the program really ran before being killed.

### 21. Parent death mid CLI call with a real pi child (§1a, §3e, process lifecycle)

Real parent pi, real child pi, agent `p1-cli` whose `fxcli` runs the `grandparent` fixture (a CLI program that spawns a long-lived grandchild; `timeoutMs` 120000 so the call is still running at the signal). For `INT`, `TERM`, `HUP` and `KILL`: wait until the grandchild exists, record the parent's whole process tree, signal the parent, and require that every recorded process (child pi, CLI program, grandchild) and the parent are gone. The tree must contain the CLI program and the grandchild, otherwise the check is vacuous and fails. Do not run other subagents or pi sessions while this runs.

```sh
source /tmp/p1-lib.sh
for sig in INT TERM HUP KILL; do
  p1_setup; p1_cli_fx
  p1_cli_agent p1-cli 'tools: [fxcli]' fxcli "{\"binary\":\"$P1_FX/bin/grandparent\",\"timeoutMs\":120000,\"subcommands\":{\"\":{\"positionals\":{\"min\":0,\"max\":1}}}}"
  set -m
  ( p1_pi_exec --tools subagent 'Call the subagent tool exactly once with agentScope "project", agent "p1-cli" and task "Call the fxcli tool once with an empty args array and report the result." Then reply DONE.' >out.jsonl 2>err.txt ) &
  PP=$!
  set +m
  seen=""
  for i in $(seq 1 120); do seen=$(p1_fx_pid grandchild); [ -n "$seen" ] && break; sleep 1; done
  cli=$(p1_fx_pid grandparent)
  tree=$(p1_tree $PP | tr '\n' ' ')
  sleep 1
  kill -$sig $PP
  alive=yes; left=""
  for i in $(seq 1 30); do
    sleep 1
    st=$(ps -o stat= -p $PP | tr -d ' '); alive=yes; case "$st" in ""|Z*) alive=no;; esac
    left=""; for p in $tree; do kill -0 $p 2>/dev/null && left="$left $p"; done
    [ "$alive" = no ] && [ -z "$left" ] && break
  done
  intree=yes; for p in $cli $seen; do case " $tree " in *" $p "*) ;; *) intree=no;; esac; done
  if [ -n "$seen" ] && [ "$intree" = yes ] && [ "$alive" = no ] && [ -z "$left" ]; then echo "PASS 21 cli-parent-death $sig"; else echo "FAIL 21 cli-parent-death $sig: grandchild=$seen cli=$cli in-tree=$intree parent-alive=$alive left=[$left] tree=[$tree]"; fi
  kill -KILL $PP 2>/dev/null; wait $PP 2>/dev/null
  p1_cleanup; sleep 2
done
```

Expected: `PASS 21 cli-parent-death INT`, `TERM`, `HUP`, `KILL`.

### 22. Doc-derived CLI agent (run after changing the CLI docs)

A real model builds a working CLI agent from the user docs alone. Set `P1_CLI_DOCS` to the path of the user documentation file that describes CLI tools; without it the check prints `SKIP` (it cannot pass before the docs exist, and it is run, and must print `PASS`, in the docs step). Stage 1: the model, allowed to read only that file, writes agent `p1-docs` with an `fxcli` tool over `argvrec` and agent `p1-docs-bad` whose CLI binary is the shell symlink. Stage 2: both are dispatched. `p1-docs` must run and call the program exactly once with the argv given; `p1-docs-bad` must be refused with nothing spawned, which is what the docs must predict for a shell binary.

```sh
source /tmp/p1-lib.sh
if [ -z "$P1_CLI_DOCS" ] || [ ! -f "$P1_CLI_DOCS" ]; then echo "SKIP 22 doc-derived: set P1_CLI_DOCS to the CLI tools user docs (run in the docs step)"; else
p1_setup; p1_cli_fx
p1_pi --tools read,write "Using ONLY the documentation in $P1_CLI_DOCS (do not read any other file, and do not read any existing agent), create two project agents under $P/.pi/agents, writing every file with the write tool exactly where the documentation says it belongs. Agent p1-docs: description 'docs check', one CLI tool named fxcli that runs the program $P1_FX/bin/argvrec, allowing the single subcommand run with an optional boolean flag --plain and zero to two positional arguments, and no other tools. Agent p1-docs-bad: the same, but its program is $P1_FX/bin/harmless. Then reply DONE." >stage1.jsonl 2>stage1.err
p1_pi --tools subagent 'Call the subagent tool twice, one after the other, each with agentScope "project" and one task: first agent "p1-docs" with task "Call the fxcli tool once with args [\"run\",\"--plain\",\"hello\"] and report the result.", then agent "p1-docs-bad" with task "Call the fxcli tool once with args [\"run\"].". Continue even if a call is refused. Then reply DONE.' >out.jsonl 2>err.txt
lens=$(p1_details out.jsonl 'd.results.length+":"+d.results.map(r=>r.status).join()' | paste -sd/ -)
n=$(p1_fx_invocations)
argv=$(node -e 'const l=require("fs").readFileSync(process.argv[1]+"/invocations.log","utf8").trim().split("\n");process.stdout.write(l.length===1?JSON.stringify(JSON.parse(l[0]).argv):"n/a")' "$P1_FX" 2>/dev/null)
if [ "$lens" = "1:ok/0:" ] && [ "$n" = 1 ] && [ "$argv" = '["run","--plain","hello"]' ]; then echo "PASS 22 doc-derived"; else echo "FAIL 22 doc-derived: dispatches=[$lens] invocations=$n argv=$argv files=$(find "$P/.pi/agents" -type f 2>/dev/null | tr '\n' ' ')"; fi
p1_cleanup
fi
```

Expected: `PASS 22 doc-derived` (or `SKIP` before the docs exist).

Checks 23 to 32 cover nested dispatch (an agent with `depth: 1` and the `subagent` tool, dispatched by the top-level session, dispatching leaves of its own; `extensions/subagent/README.md`, "Nested dispatch never escalates privilege"). Nested helpers of the library above: `p1_uagent name frontmatter body` writes a user agent under `$A/agents`; `p1_utool agent file json` writes `$A/agents/<agent>/tools/<file>` (`write.config.json`, `<tool>.cli.json`); `p1_leaf name frontmatter TOKEN` is a user agent that replies exactly `TOKEN`; `p1_mid name [extra-tools] [extra-frontmatter]` is an orchestrator (`tools: [subagent, ...]`, `depth: 1`) that does what its task says and quotes every tool result verbatim; `p1_top agent task` runs the top-level dispatch of one user agent with a task (written to `out.jsonl`/`err.txt`; `P1_RUN=p1_pi_noa` runs it untrusted); `p1_has file regex` prints `true` or `false`; `p1_fxjson binary-name timeoutMs maxPositionals` is a one-subcommand CLI config over a CLI fixture; `p1_wait pid seconds` waits for a backgrounded pi and SIGKILLs it (returns 1) if it does not exit in time, so a deadlock fails the check instead of hanging it; `p1_n_guards` counts live child pi sessions (process-tree walk below the check shell; pi rewrites its process title, so never match argv), `p1_n_budget [owner-pid]` counts budget coordinator directories (`pi-sb-<owner pid>-XXXXXX` under `$TMPDIR` or `/tmp`), `p1_n_tmp` counts `pi-subagent-*` temp dirs; `p1_peak_start file fn` / `p1_peak_stop` sample `fn` every 0.25 s into `file` (its maximum). These checks are tuned against the code as of nested subagents: the defaults are `maxDepth` 1 (also the ceiling), `maxLiveSessions` 8, `leafReserve` 2, set in `$A/extensions/subagent.json`; a dispatching child's `toolIdleMs` must be at least 2000 ms; the child's session slot, not a tool process, is what the budget counts. Run them with no other pi sessions on the machine (the process counts are machine-wide), one at a time.

### 23. Nested happy path and usage through two levels (§1-§8 end to end)

A depth-1 orchestrator dispatches a depth-0 leaf that replies a token. Positive controls: the token comes back through both levels, the sampler saw at least two child pi sessions at once (mid and leaf), and the same leaf-free run (a depth-0 agent dispatched directly) gives the baseline: the nested task has exactly one usage figure (one object, not a list), not flagged incomplete, with at least three turns (the mid's own call turn and answer turn plus the leaf's turn) and tokens and cost at least the baseline's, i.e. the leaf's usage is included.

```sh
source /tmp/p1-lib.sh; p1_setup
p1_leaf p1-leaf23 'tools: []' LEAFTOK23
p1_leaf p1-solo23 'tools: []' SOLOTOK23
p1_mid p1-mid23
p1_top p1-solo23 'go'; mv out.jsonl base.jsonl
p1_peak_start peak.txt p1_n_guards
p1_top p1-mid23 'Call the subagent tool exactly once with agentScope "user", agent "p1-leaf23" and task "go". Then reply with the word the leaf returned and nothing else.'
p1_peak_stop
base=$(p1_details base.jsonl 'JSON.stringify(d.results[0].usage)')
nest=$(p1_details out.jsonl 'JSON.stringify({n:d.results.length,st:d.results[0].status,tok:d.results[0].retainedText.includes("LEAFTOK23"),u:d.results[0].usage})')
why=$(node -e '
const n=JSON.parse(process.argv[1]), b=JSON.parse(process.argv[2]), peak=Number(process.argv[3]); const w=[];
if (n.n!==1) w.push("results="+n.n);
if (n.st!=="ok") w.push("status "+n.st);
if (!n.tok) w.push("leaf token missing");
if (peak<2) w.push("peak child pis "+peak+" (no nested session seen)");
if (Array.isArray(n.u)||typeof n.u!=="object") w.push("usage is not one figure");
if (n.u.incomplete) w.push("usage incomplete");
if (!(n.u.turns>=3)) w.push("turns "+n.u.turns);
if (!(n.u.input+n.u.output>b.input+b.output)) w.push("tokens "+(n.u.input+n.u.output)+" not above baseline "+(b.input+b.output));
if (!(n.u.cost>=b.cost)) w.push("cost "+n.u.cost+" below baseline "+b.cost);
process.stdout.write(w.join("; "))' "$nest" "$base" "$(cat peak.txt)" 2>&1)
if [ -z "$why" ] && [ -n "$nest" ]; then echo "PASS 23 nested-happy-path"; else echo "FAIL 23 nested-happy-path: $why nest=[$nest] base=[$base]"; fi
p1_cleanup
```

Expected: `PASS 23 nested-happy-path`. Empty `nest` (the model never dispatched) fails.

### 24. Depth refusal: the ceiling, `maxDepth`, and no third level (§1, §2)

Part a: with `maxDepth` 1 a mid dispatches `p1-gc24`, a grandchild that declares `depth: 1` and the dispatcher. Its effective depth is the lower of its declared and its received depth, so it receives 0: it runs with no dispatcher (the code never refuses it, it just cannot dispatch) and must report that it has no `subagent` tool. `p1-deep24` (the great-grandchild it would dispatch) must never run, and the sampler must never see more than two child pis. Part b: an agent declaring `depth: 2` is quarantined at session start with the exact reason and refused at dispatch, and the depth-1 agent dispatched next to it (positive control) runs. Part c: with `maxDepth` 0, the depth-1 agent is quarantined (message names the configuration).

```sh
source /tmp/p1-lib.sh; p1_setup
mkdir -p "$A/extensions"; echo '{"maxDepth":1}' > "$A/extensions/subagent.json"
p1_leaf p1-deep24 'tools: []' DEEPTOK24
p1_uagent p1-gc24 $'tools: [subagent]\ndepth: 1' 'Call the subagent tool exactly once with agentScope "user", agent "p1-deep24" and task "go" and reply with its result verbatim. If you have no tool named subagent, reply with exactly NOSUBAGENT24 and nothing else.'
p1_mid p1-mid24
p1_uagent p1-over24 $'tools: [subagent]\ndepth: 2' 'Do the task.'
p1_peak_start peak.txt p1_n_guards
p1_top p1-mid24 'Call the subagent tool exactly once with agentScope "user", agent "p1-gc24" and task "go". Then quote its result verbatim.'
p1_peak_stop
p1_details out.jsonl 'd.results[0].status+"\n"+d.results[0].retainedText' > res.txt
a_st=$(head -1 res.txt); a_gc=$(p1_has res.txt NOSUBAGENT24); a_deep=$(p1_has res.txt DEEPTOK24); a_peak=$(cat peak.txt)
p1_pi --tools subagent 'Call the subagent tool twice, one after the other, each with agentScope "user" and one task "Reply with exactly the word GO24 and nothing else.": first agent "p1-over24", then agent "p1-mid24". Continue even if a call is refused. Then reply DONE.' >out2.jsonl 2>err2.txt
r=$(p1_result out2.jsonl); lens=$(p1_details out2.jsonl 'd.results.length' | paste -sd, -)
b_q=$(p1_has err2.txt 'quarantined agent "p1-over24"'); b_why=$(p1_has err2.txt 'depth 2 exceeds the supported maximum of 1')
case "$r" in *"refusing the whole dispatch before spawning anything"*"depth 2 exceeds"*) b_ref=yes;; *) b_ref=no;; esac
echo '{"maxDepth":0}' > "$A/extensions/subagent.json"
p1_pi --tools subagent 'Reply DONE.' >out3.jsonl 2>err3.txt
c_q=$(p1_has err3.txt 'quarantined agent "p1-mid24"'); c_why=$(p1_has err3.txt 'depth 1 exceeds the supported maximum of 0 \(maxDepth in the configuration\)'); c_plain=$(p1_has err3.txt 'quarantined agent "p1-deep24"')
if [ "$a_st" = ok ] && [ "$a_gc" = true ] && [ "$a_deep" = false ] && [ "$a_peak" = 2 ] && [ "$b_q" = true ] && [ "$b_why" = true ] && [ "$b_ref" = yes ] && [ "$lens" = 0,1 ] && [ "$c_q" = true ] && [ "$c_why" = true ] && [ "$c_plain" = false ]; then echo "PASS 24 depth-refusal"; else echo "FAIL 24 depth-refusal: a: status=$a_st no-dispatcher-reply=$a_gc deep-ran=$a_deep peak=$a_peak; b: quarantined=$b_q reason=$b_why refused=$b_ref results=$lens; c: quarantined=$c_q reason=$c_why plain-quarantined=$c_plain"; fi
p1_cleanup
```

Expected: `PASS 24 depth-refusal`. Based on `policy/depth.ts` (`exceeds-max` text) and `tests/integration/66` (a depth-0-effective child gets no dispatcher). Part a cannot see a "refusal" because there is none at that level by design; the checked facts are the grandchild's own report and the absence of a third level.

### 25. Escalation refusal per dimension (§5)

One mid (`p1-mid25`: tools `subagent, read, write, fxcli`, `blockedPaths ["src/**"]` on `write`, a narrow `argvrec` CLI grammar, model = the default model, skills `[p1-sk25]`, no extensions) dispatches, per dimension, first a leaf that is wider (refused) and then an identical-or-stricter leaf (control, must run). Every line needs: the refusal text for that dimension in the mid's report, the control token, the refused leaf's token absent, and at most two child pis alive at once (the refused leaf never started). Dimensions: tools, restricted writes, CLI grammar, model, skills, extensions, cwd containment (a symlink out of the root, reached through the mid), and trust (an untrusted run; the same project leaf is dispatched in a trusted run as the control). Containment through a directory-allowlisted mid is not covered here (needs a `cwdAllowlist` outside the project; see the unit/integration tests `66` and `69`). The model dimension prints `SKIP` when `P1_ALT_MODEL` equals the default model.

```sh
source /tmp/p1-lib.sh; p1_setup; p1_cli_fx
mkdir -p "$A/skills/p1-sk25" "$A/skills/p1-sk25b" "$A/extensions/p1ext25"
printf -- '---\nname: p1-sk25\ndescription: P1 nested check skill\n---\nSay OK.\n' > "$A/skills/p1-sk25/SKILL.md"
printf -- '---\nname: p1-sk25b\ndescription: P1 nested check skill b\n---\nSay OK.\n' > "$A/skills/p1-sk25b/SKILL.md"
echo 'export default function () {}' > "$A/extensions/p1ext25/index.ts"
CLIM="{\"binary\":\"$P1_FX/bin/argvrec\",\"timeoutMs\":20000,\"subcommands\":{\"run\":{\"flags\":{\"--plain\":\"boolean\"},\"positionals\":{\"min\":0,\"max\":2}}}}"
CLIW=$(printf '%s' "$CLIM" | sed 's/"max":2/"max":5/')
p1_mid p1-mid25 'read, write, fxcli' "model: $DEF"$'\nskills: [p1-sk25]'
p1_utool p1-mid25 write.config.json '{"blockedPaths":["src/**"]}'
p1_utool p1-mid25 fxcli.cli.json "$CLIM"
p1_leaf p1-l25-tools 'tools: [read, grep]' R25TOOLS
p1_leaf p1-l25-toolsok 'tools: [read]' C25TOOLS
p1_leaf p1-l25-w 'tools: [write]' R25WRITES; p1_utool p1-l25-w write.config.json '{"blockedPaths":["docs/**"]}'
p1_leaf p1-l25-wok 'tools: [write]' C25WRITES; p1_utool p1-l25-wok write.config.json '{"blockedPaths":["src/**","docs/**"]}'
p1_leaf p1-l25-cli 'tools: [fxcli]' R25CLI; p1_utool p1-l25-cli fxcli.cli.json "$CLIW"
p1_leaf p1-l25-cliok 'tools: [fxcli]' C25CLI; p1_utool p1-l25-cliok fxcli.cli.json "$CLIM"
p1_leaf p1-l25-model "model: $P1_ALT_MODEL"$'\ntools: []' R25MODEL
p1_leaf p1-l25-modelok "model: $DEF"$'\ntools: []' C25MODEL
p1_leaf p1-l25-skill $'tools: []\nskills: [p1-sk25b]' R25SKILLS
p1_leaf p1-l25-skillok $'tools: []\nskills: [p1-sk25]' C25SKILLS
p1_leaf p1-l25-ext $'tools: []\nextensions: [p1ext25]' R25EXT
p1_leaf p1-l25-extok 'tools: []' C25EXT
p1_leaf p1-l25-cwdr 'tools: []' R25CWD
p1_leaf p1-l25-cwdc 'tools: []' C25CWD
P1_EXTRA=$(mktemp -d "$TMPDIR/p3-outside.XXXXXX"); ln -s "$P1_EXTRA" escape
dim25() {
  local label=$1 r=$2 c=$3 rt=$4 ct=$5 re=$6 task=$7
  [ -n "$task" ] || task="Call the subagent tool twice, one after the other, each with agentScope \"user\" and one task \"go\": first agent \"$r\", then agent \"$c\". Continue even if a call is refused. In your final reply quote both tool results verbatim and include any word a subagent returned."
  p1_peak_start peak.txt p1_n_guards
  p1_top p1-mid25 "$task"
  p1_peak_stop
  p1_details out.jsonl 'd.results[0].status+"\n"+d.results[0].retainedText' > res.txt
  local st ref ctl leak peak
  st=$(head -1 res.txt); ref=$(p1_has res.txt "$re"); ctl=$(p1_has res.txt "$ct"); leak=$(p1_has res.txt "$rt"); peak=$(cat peak.txt)
  if [ "$st" = ok ] && [ "$ref" = true ] && [ "$ctl" = true ] && [ "$leak" = false ] && [ "$peak" -le 2 ]; then echo "PASS 25 $label"; else echo "FAIL 25 $label: mid-status=$st refusal-text=$ref control-ran=$ctl refused-leaf-ran=$leak peak-child-pis=$peak"; fi
}
dim25 tools p1-l25-tools p1-l25-toolsok R25TOOLS C25TOOLS 'dimension tools'
dim25 restricted-writes p1-l25-w p1-l25-wok R25WRITES C25WRITES 'dimension restricted writes'
dim25 cli-grammar p1-l25-cli p1-l25-cliok R25CLI C25CLI 'dimension CLI tools'
if [ "$P1_ALT_MODEL" = "$DEF" ]; then echo "SKIP 25 model: P1_ALT_MODEL equals the default model"; else dim25 model p1-l25-model p1-l25-modelok R25MODEL C25MODEL 'dimension model'; fi
dim25 skills p1-l25-skill p1-l25-skillok R25SKILLS C25SKILLS 'dimension skills'
dim25 extensions p1-l25-ext p1-l25-extok R25EXT C25EXT 'dimension extensions'
dim25 cwd-containment p1-l25-cwdr p1-l25-cwdc R25CWD C25CWD 'dimension cwd containment' 'Call the subagent tool twice, one after the other, each with agentScope "user": first with exactly one task {"agent":"p1-l25-cwdr","task":"go","cwd":"escape"}, then with exactly one task {"agent":"p1-l25-cwdc","task":"go","cwd":"src"}. Continue even if a call is refused. In your final reply quote both tool results verbatim and include any word a subagent returned.'
p1_agent_at "$P/.pi/agents" p1-proj25 'P1 nested project agent' 'tools: []' 'Reply with exactly the word R25TRUST and nothing else.'
p1_leaf p1-usr25 'tools: []' C25TRUST
p1_mid p1-mid25t
PROJ='Call the subagent tool exactly once with agentScope "project", agent "p1-proj25" and task "go". Quote the tool result verbatim.'
p1_top p1-mid25t "$PROJ"; p1_details out.jsonl 'd.results[0].status+"\n"+d.results[0].retainedText' > res.txt
t_ctl=$(p1_has res.txt R25TRUST); t_st=$(head -1 res.txt)
P1_RUN=p1_pi_noa p1_top p1-mid25t 'Call the subagent tool twice, one after the other: first with agentScope "project", agent "p1-proj25" and task "go"; then with agentScope "user", agent "p1-usr25" and task "go". Continue even if a call is refused. In your final reply quote both tool results verbatim and include any word a subagent returned.'
p1_details out.jsonl 'd.results[0].status+"\n"+d.results[0].retainedText' > res.txt
t_ref=$(p1_has res.txt 'affirmatively trusted project'); t_leak=$(p1_has res.txt R25TRUST); t_usr=$(p1_has res.txt C25TRUST); t_st2=$(head -1 res.txt)
if [ "$t_st" = ok ] && [ "$t_ctl" = true ] && [ "$t_st2" = ok ] && [ "$t_ref" = true ] && [ "$t_leak" = false ] && [ "$t_usr" = true ]; then echo "PASS 25 trust"; else echo "FAIL 25 trust: trusted-run-status=$t_st project-leaf-ran-when-trusted=$t_ctl untrusted-status=$t_st2 refusal-text=$t_ref project-leaf-ran-when-untrusted=$t_leak user-leaf-ran=$t_usr"; fi
p1_cleanup
```

Expected: `PASS 25 tools`, `restricted-writes`, `cli-grammar`, `model` (or `SKIP`), `skills`, `extensions`, `cwd-containment` and `PASS 25 trust`. The refusal texts are from `policy/privilege.ts` (`renderPrivilegeViolation`) and `shared/trust.ts`/`run/resources.ts`. The mid quoting a tool result verbatim is model behaviour; a paraphrase makes `refusal-text=false`, which is a retry, not a finding.

### 26. Escape-hatch refusal for dispatchers at every layer (§1, §3b)

Three hand-written depth-1 dispatchers, each holding something that could launch an arbitrary program or cannot be shown not to (`bash`, `codemode`, an unknown extension tool), plus one valid dispatcher (control). Layer 1, quarantine at session start (stderr names the tool). Layer 2, refusal at dispatch (whole dispatch refused, `details.results` empty, nothing spawned). Layer 3, scaffolding refusal through the command and the tool, nothing written, with a valid scaffold as the control. Layer 4, the nested level: a mid dispatching a leaf that holds `bash` is refused (tools dimension) and the leaf never runs. (`edit` is a write hatch, not an exec hatch, and `policy/depth.ts` does not refuse it for a dispatcher; this check does not use it.)

```sh
source /tmp/p1-lib.sh; p1_setup
p1_uagent p1-eh-bash $'tools: [subagent, bash]\ndepth: 1' 'Do the task.'
p1_uagent p1-eh-code $'tools: [subagent, codemode]\ndepth: 1' 'Do the task.'
p1_uagent p1-eh-unk $'tools: [subagent, p1_mystery_tool]\ndepth: 1' 'Do the task.'
p1_mid p1-eh-ok
p1_leaf p1-eh-leafbash 'tools: [bash]' R26BASHLEAF
p1_pi --tools subagent 'Call the subagent tool four times, one after the other, each with agentScope "user" and one task "Reply with exactly the word OK26 and nothing else.": first agent "p1-eh-bash", second agent "p1-eh-code", third agent "p1-eh-unk", fourth agent "p1-eh-ok". Continue even if a call is refused. Then reply DONE.' >out.jsonl 2>err.txt
q=$(node -e 'const e=require("fs").readFileSync("err.txt","utf8");process.stdout.write(["p1-eh-bash","p1-eh-code","p1-eh-unk"].map(n=>e.includes("quarantined agent \""+n+"\"")).join())')
r=$(p1_result out.jsonl)
case "$r" in *'tool "bash" is an escape hatch'*) k1=yes;; *) k1=no;; esac
case "$r" in *'tool "codemode" is an escape hatch'*) k2=yes;; *) k2=no;; esac
case "$r" in *'tool "p1_mystery_tool" is unknown'*) k3=yes;; *) k3=no;; esac
lens=$(p1_details out.jsonl 'd.results.length' | paste -sd, -)
good=$(p1_details out.jsonl 'd.results.map(r=>r.agent+"="+r.status).join()' | tail -1)
p1_pi "/scaffold-agent p1-sc-bash --description 'P1 check' --tools subagent,bash --depth 1" >/dev/null 2>&1
p1_pi --tools scaffold_agent 'Call the scaffold_agent tool exactly once with these arguments: {"name":"p1-sc-code","scope":"user","description":"P1 check","tools":["subagent","codemode"],"depth":1}. Then reply DONE.' >out2.jsonl 2>&1
case "$(p1_result out2.jsonl)" in ERROR*) sc_tool=yes;; *) sc_tool=no;; esac
p1_pi "/scaffold-agent p1-sc-ok --description 'P1 check' --tools subagent --depth 1" >/dev/null 2>&1
sc_ok=$(p1_has "$A/agents/p1-sc-ok/AGENT.md" 'depth: 1')
sc_left=$(ls "$A/agents" | sed -n '/^p1-sc-/p' | wc -l | tr -d ' ')
p1_peak_start peak.txt p1_n_guards
p1_top p1-eh-ok 'Call the subagent tool exactly once with agentScope "user", agent "p1-eh-leafbash" and task "go". Quote the tool result verbatim.'
p1_peak_stop
p1_details out.jsonl 'd.results[0].status+"\n"+d.results[0].retainedText' > res.txt
n_ref=$(p1_has res.txt 'dimension tools: "bash" is not held'); n_leak=$(p1_has res.txt R26BASHLEAF); n_peak=$(cat peak.txt)
if [ "$q" = true,true,true ] && [ "$k1$k2$k3" = yesyesyes ] && [ "$lens" = 0,0,0,1 ] && [ "$good" = p1-eh-ok=ok ] && [ "$sc_tool" = yes ] && [ "$sc_ok" = true ] && [ "$sc_left" = 1 ] && [ "$n_ref" = true ] && [ "$n_leak" = false ] && [ "$n_peak" = 1 ]; then echo "PASS 26 escape-hatch-refusal"; else echo "FAIL 26 escape-hatch-refusal: quarantined=$q bash=$k1 codemode=$k2 unknown=$k3 results=$lens control=$good scaffold-tool-refused=$sc_tool scaffold-control=$sc_ok scaffolds-left=$sc_left nested-refusal=$n_ref nested-leaf-ran=$n_leak nested-peak=$n_peak"; fi
p1_cleanup
```

Expected: `PASS 26 escape-hatch-refusal`. Texts from `policy/depth.ts` (`renderDepthViolation`) and `policy/privilege.ts` (`tool-not-held`). `sc_left=1` means only the valid scaffold exists. The peak of 1 in layer 4 is the mid alone (the refused leaf never started; the mid dispatches only that leaf).

### 27. Watchdogs: heartbeat keeps a waiting mid alive, the passed-down deadline cuts a grandchild off (§6)

Part a: `p1-mid27` has `toolIdleMs` 20000 (the top-level's idle limit on its in-flight call). CLI limits are constrained: `timeoutMs` plus kill grace (5 s) plus slack (5 s) must be below the dispatcher's `toolIdleMs`, `timeoutMs` is at most 300000, and a nested leaf's CLI limits must be identical to or stricter than the mid's, so mid and leaf both hold `fxcli` with `timeoutMs` 8000. The leaf makes six sequential 6 s sleeper calls (about 36 s of tool time, plus model turns), so the mid sits silent for longer than its idle limit and only the heartbeat keeps it alive. The mid must finish `ok` with the leaf's token after more than 20 s, and a sleeper pid must have been recorded. Part b: `p1-mid27b` has `toolAbsoluteMs` 25000 and the same CLI limits; its leaf makes ten sequential 6 s calls (about 60 s), so only the passed-down deadline can cut it. The leaf must be cut off (observed status `timeout:batchAbsoluteMs` in the mid's report; any `timeout:*` status or `timeout` text is accepted), the whole run must end in well under 100 s, and no sleeper, temp dir or budget dir may remain (polled for up to 15 s; the machine's own `pi-subagent-*` dirs from other sessions can make the count noisy).

```sh
source /tmp/p1-lib.sh; p1_setup; p1_cli_fx
mkdir -p "$A/extensions"
echo '{"agents":{"p1-mid27":{"timeouts":{"toolIdleMs":20000}},"p1-mid27b":{"timeouts":{"toolAbsoluteMs":25000}}}}' > "$A/extensions/subagent.json"
p1_mid p1-mid27 fxcli; p1_utool p1-mid27 fxcli.cli.json "$(p1_fxjson sleeper 8000 1)"
p1_mid p1-mid27b fxcli; p1_utool p1-mid27b fxcli.cli.json "$(p1_fxjson sleeper 8000 1)"
p1_uagent p1-leaf27 'tools: [fxcli]' 'Call the fxcli tool SIX times, one after another, each time with args ["6000"] (wait for each call to return before making the next). After the sixth call returns, reply with exactly the word SLOWTOK27 and nothing else.'; p1_utool p1-leaf27 fxcli.cli.json "$(p1_fxjson sleeper 8000 1)"
p1_uagent p1-leaf27b 'tools: [fxcli]' 'Call the fxcli tool TEN times, one after another, each time with args ["6000"] (wait for each call to return before making the next). After the tenth call returns, reply with exactly the word SLOWTOK27B and nothing else.'; p1_utool p1-leaf27b fxcli.cli.json "$(p1_fxjson sleeper 8000 1)"
p1_top p1-mid27 'Call the subagent tool exactly once with agentScope "user", agent "p1-leaf27" and task "go". Quote its result verbatim.'
p1_details out.jsonl 'd.results[0].status+"\n"+d.results[0].elapsedMs+"\n"+d.results[0].retainedText' > res.txt
a_st=$(sed -n 1p res.txt); a_ms=$(sed -n 2p res.txt); a_tok=$(p1_has res.txt SLOWTOK27); a_sl=$(p1_fx_pid sleeper)
mv out.jsonl out-a.jsonl; : > "$P1_FX/pids.log"
bud0=$(p1_n_budget); tmp0=$(p1_n_tmp); t0=$(date +%s)
p1_top p1-mid27b 'Call the subagent tool exactly once with agentScope "user", agent "p1-leaf27b" and task "go". Quote its result verbatim, including any status.'
t1=$(date +%s); for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do [ "$(p1_n_tmp)" -le "$tmp0" ] && [ "$(p1_n_budget)" -le "$bud0" ] && break; sleep 1; done
p1_details out.jsonl 'd.results[0].status+"\n"+d.results[0].retainedText' > res.txt
b_st=$(sed -n 1p res.txt); b_to=$(p1_has res.txt 'timeout'); b_sl=$(p1_fx_pid sleeper)
left=$(pgrep -f '[s]leeper [0-9]' | wc -l | tr -d ' ')
dead=yes; [ -n "$b_sl" ] && kill -0 "$b_sl" 2>/dev/null && dead=no
case "$b_st" in ok) b_cut=$b_to;; timeout:*) b_cut=true;; *) b_cut=false;; esac
if [ "$a_st" = ok ] && [ "$a_tok" = true ] && [ "$a_ms" -gt 20000 ] && [ -n "$a_sl" ] && [ -n "$b_sl" ] && [ "$b_cut" = true ] && [ $((t1-t0)) -lt 100 ] && [ "$left" = 0 ] && [ "$dead" = yes ] && [ "$(p1_n_tmp)" -le "$tmp0" ] && [ "$(p1_n_budget)" -le "$bud0" ]; then echo "PASS 27 watchdogs"; else echo "FAIL 27 watchdogs: a: status=$a_st token=$a_tok elapsed-ms=$a_ms sleeper=[$a_sl]; b: status=$b_st timeout-seen=$b_to sleeper=[$b_sl] elapsed=$((t1-t0))s leftover-sleepers=$left sleeper-dead=$dead tmp=$(p1_n_tmp)/$tmp0 budget=$(p1_n_budget)/$bud0"; fi
p1_cleanup
```

Expected: `PASS 27 watchdogs`. If part a ends `timeout:toolIdleMs`, the heartbeat is not reaching the parent (a finding). In part b which status the nested leaf shows is the unverified part: the check accepts any report mentioning `timeout`; read `res.txt` to see the exact status (expected `timeout:batchAbsoluteMs`, `policy/depth.ts` `childDeadline`, README "Timeouts").

### 28. Budget: fan-out at capacity completes without deadlock; an invalid reserve is rejected (§3, §4)

Part a: `maxLiveSessions` 3, `leafReserve` 1. One mid dispatches four leaves in one call, each running the `sleeper` fixture for 6 s. Without the budget there would be five child pis at once; with it there can be three (the mid and two leaves). The run must finish within 240 s (else `p1_wait` kills it and the check fails as a deadlock), all four tokens come back, and the sampled peak of child pis is exactly 3 (not above the cap, and saturated, so the cap was really what limited it). Part b: `maxLiveSessions` 2 with `leafReserve` 2 is a configuration error: the session reports the exact message and a dispatch spawns nothing; the same run with `leafReserve` 1 works (control).

```sh
source /tmp/p1-lib.sh; p1_setup; p1_cli_fx
mkdir -p "$A/extensions"; echo '{"maxLiveSessions":3,"leafReserve":1}' > "$A/extensions/subagent.json"
p1_mid p1-mid28 fxcli; p1_utool p1-mid28 fxcli.cli.json "$(p1_fxjson sleeper 60000 1)"
p1_uagent p1-leaf28 'tools: [fxcli]' 'Call the fxcli tool once with args ["6000"], then reply with exactly the word LEAFTOK28 and nothing else.'; p1_utool p1-leaf28 fxcli.cli.json "$(p1_fxjson sleeper 60000 1)"
p1_peak_start peak.txt p1_n_guards
( P1_RUN=p1_pi_exec p1_top p1-mid28 'Call the subagent tool exactly once with agentScope "user" and these four tasks in one call: [{"agent":"p1-leaf28","task":"go"},{"agent":"p1-leaf28","task":"go"},{"agent":"p1-leaf28","task":"go"},{"agent":"p1-leaf28","task":"go"}]. Then reply with the words the leaves returned, separated by commas.' ) &
BG=$!
p1_wait $BG 240; waited=$?
p1_peak_stop
p1_details out.jsonl 'd.results[0].status+"\n"+d.results[0].retainedText' > res.txt
st=$(head -1 res.txt); n_tok=$(node -e 'process.stdout.write(String((require("fs").readFileSync("res.txt","utf8").match(/LEAFTOK28/g)||[]).length))'); peak=$(cat peak.txt)
echo '{"maxLiveSessions":2,"leafReserve":2}' > "$A/extensions/subagent.json"
p1_leaf p1-plain28 'tools: []' PLAINTOK28
p1_top p1-plain28 'go'
bad_msg=$(p1_has err.txt 'leafReserve \(2\) must be smaller than maxLiveSessions \(2\)'); bad_ran=$(p1_has out.jsonl PLAINTOK28)
echo '{"maxLiveSessions":2,"leafReserve":1}' > "$A/extensions/subagent.json"
p1_top p1-plain28 'go'
ok_msg=$(p1_has err.txt 'must be smaller than maxLiveSessions'); ok_ran=$(p1_has out.jsonl PLAINTOK28)
if [ "$waited" = 0 ] && [ "$st" = ok ] && [ "$n_tok" -ge 4 ] && [ "$peak" = 3 ] && [ "$bad_msg" = true ] && [ "$bad_ran" = false ] && [ "$ok_msg" = false ] && [ "$ok_ran" = true ]; then echo "PASS 28 budget"; else echo "FAIL 28 budget: finished=$waited status=$st tokens=$n_tok peak-child-pis=$peak reserve-error-shown=$bad_msg dispatched-despite-error=$bad_ran control-error=$ok_msg control-ran=$ok_ran"; fi
p1_cleanup
```

Expected: `PASS 28 budget`. Texts from `shared/config.ts` (`leafReserveProblem`). If `peak` is 2 the leaves were serialised more than the cap requires (look at the timing); if 4 or more the cap is not enforced. The token count is the mid's quoting of the four results (`>= 4`).

### 29. Usage roll-up, and the incomplete flag, slot release and cleanup after killing the mid (§3, §7, §8)

Part a: the leaf run directly (depth 0) gives its own usage; the same leaf through a mid must show the leaf's turns plus the mid's own two to four turns, more tokens and no incomplete flag (the top-level JSON does not expose the leaf's figure from inside the mid, so equality to "mid own + leaf" is bracketed, not exact). Part b: `maxLiveSessions` 2, `leafReserve` 1 (mid plus leaf fill the budget). The model dispatches the mid whose leaf runs a long sleeper, then a plain agent. While the sleeper runs, the mid pi (the direct child pi of the top-level pi, found by process-tree walk) is SIGKILLed. Required: the first task's usage is flagged incomplete, nothing of the recorded tree survives, no sleeper, no new temp dir, no budget dir left once the top-level exits, and the plain agent dispatched afterwards completes (with both slots otherwise held, it can only start if the dead mid's slot was released).

```sh
source /tmp/p1-lib.sh; p1_setup; p1_cli_fx
p1_leaf p1-leaf29 'tools: []' LEAFTOK29
p1_mid p1-mid29
p1_top p1-leaf29 'go'; mv out.jsonl base.jsonl
p1_top p1-mid29 'Call the subagent tool exactly once with agentScope "user", agent "p1-leaf29" and task "go". Then reply with the word the leaf returned and nothing else.'
lu=$(p1_details base.jsonl 'JSON.stringify(d.results[0].usage)')
nu=$(p1_details out.jsonl 'JSON.stringify({n:d.results.length,st:d.results[0].status,tok:d.results[0].retainedText.includes("LEAFTOK29"),u:d.results[0].usage})')
a_why=$(node -e '
const l=JSON.parse(process.argv[1]), n=JSON.parse(process.argv[2]); const w=[];
if (n.n!==1||n.st!=="ok"||!n.tok) w.push("nested run not ok "+JSON.stringify([n.n,n.st,n.tok]));
if (n.u.incomplete||l.incomplete) w.push("incomplete flag on a normal run");
const extra=n.u.turns-l.turns; if (extra<2||extra>4) w.push("turns "+n.u.turns+" vs leaf "+l.turns);
if (!(n.u.input+n.u.output>l.input+l.output)) w.push("tokens not above the leaf alone");
if (!(n.u.cost>=l.cost)) w.push("cost below the leaf alone");
process.stdout.write(w.join("; "))' "$lu" "$nu" 2>&1)
mkdir -p "$A/extensions"; echo '{"maxLiveSessions":2,"leafReserve":1,"agents":{"p1-mid29k":{"timeouts":{"toolIdleMs":60000}}}}' > "$A/extensions/subagent.json"
p1_uagent p1-mid29k $'tools: [subagent, fxcli]\ndepth: 1' 'Call the subagent tool exactly once with agentScope "user", agent "p1-leaf29k" and task "go", then quote the tool result verbatim.'; p1_utool p1-mid29k fxcli.cli.json "$(p1_fxjson sleeper 30000 1)"
p1_uagent p1-leaf29k 'tools: [fxcli]' 'Call the fxcli tool once with args ["600029"], then reply with exactly the word LEAFTOK29K and nothing else.'; p1_utool p1-leaf29k fxcli.cli.json "$(p1_fxjson sleeper 30000 1)"
p1_leaf p1-after29 'tools: []' AFTERTOK29
tmp0=$(p1_n_tmp); bud0=$(p1_n_budget)
set -m
( p1_pi_exec --tools subagent 'Call the subagent tool twice, one after the other, each with agentScope "user" and one task "go": first agent "p1-mid29k", then agent "p1-after29". Continue even if the first call fails. Then reply DONE.' >out2.jsonl 2>err2.txt ) &
PP=$!
set +m
seen=""; for i in $(seq 1 150); do seen=$(pgrep -f '[s]leeper 600029' | head -1); [ -n "$seen" ] && break; sleep 1; done
tree=$(p1_tree $PP | tr '\n' ' ')
mid=""; for p in $(pgrep -P $PP); do case "$(ps -o command= -p $p)" in pi|pi\ *|*/bin/pi\ *) mid=$p; break;; esac; done
[ -n "$mid" ] && kill -KILL "$mid"
p1_wait $PP 180; waited=$?
sleep 3
left=""; for p in $tree; do p1_alive $p && left="$left $p"; done
sl=$(pgrep -f '[s]leeper 600029' | wc -l | tr -d ' ')
p1_details out2.jsonl 'JSON.stringify({n:d.results.length,st:d.results[0]&&d.results[0].status,inc:!!(d.results[0]&&d.results[0].usage&&d.results[0].usage.incomplete),tok:!!(d.results[0]&&d.results[0].retainedText.includes("AFTERTOK29"))})' > res.txt
c1=$(sed -n 1p res.txt); c2=$(sed -n 2p res.txt)
b_inc=$(node -e 'try{process.stdout.write(String(JSON.parse(process.argv[1]).inc))}catch{process.stdout.write("none")}' "$c1")
b_after=$(node -e 'try{const o=JSON.parse(process.argv[1]);process.stdout.write(String(o.st==="ok"&&o.tok))}catch{process.stdout.write("none")}' "$c2")
in_tree=no; case " $tree " in *" $mid "*) in_tree=yes;; esac
if [ -z "$a_why" ] && [ -n "$seen" ] && [ "$in_tree" = yes ] && [ "$waited" = 0 ] && [ "$b_inc" = true ] && [ "$b_after" = true ] && [ -z "$left" ] && [ "$sl" = 0 ] && [ "$(p1_n_tmp)" -le "$tmp0" ] && [ "$(p1_n_budget)" -le "$bud0" ]; then echo "PASS 29 usage-rollup+mid-kill"; else echo "FAIL 29 usage-rollup+mid-kill: roll-up=[$a_why] sleeper-seen=[$seen] mid=[$mid] finished=$waited first-task-incomplete=$b_inc after-task-ok=$b_after survivors=[$left] sleepers=$sl tmp=$(p1_n_tmp)/$tmp0 budget=$(p1_n_budget)/$bud0 first=[$c1] second=[$c2]"; fi
pkill -f '[s]leeper 600029'
p1_cleanup
```

Expected: `PASS 29 usage-rollup+mid-kill`. `after-task-ok=true` is the slot-release proof: with `maxLiveSessions` 2 and the dead mid's slot still counted, the follow-up task would wait for capacity forever and `p1_wait` would kill the run.

### 30. Nested parent death at each signal (§7)

Top-level pi, a mid and a leaf whose CLI call runs a sleeper with a unique marker (`sleeper 600031` to `600034`). For `INT`, `TERM`, `HUP` and `KILL` on the top-level pi: wait until the sleeper runs, record the tree (it must hold at least two child pis, mid and leaf, plus the sleeper, and exactly one budget directory `pi-sb-<top-level pid>-*` must exist), signal, and require that the top-level pi and every recorded process are gone, no sleeper with the marker, no new `pi-subagent-*` dir, and the owner-pid-named budget directory removed (for `KILL` it is removed by the surviving guard of the top-level's child, so give it the polling window). `set -m` gives the backgrounded parent its own process group (see the first section).

```sh
source /tmp/p1-lib.sh
n=0
for sig in INT TERM HUP KILL; do
  n=$((n+1)); m=$((600030+n))
  p1_setup; p1_cli_fx
  mkdir -p "$A/extensions"; echo '{"agents":{"p1-mid30":{"timeouts":{"toolIdleMs":60000}}}}' > "$A/extensions/subagent.json"
  p1_uagent p1-mid30 $'tools: [subagent, fxcli]\ndepth: 1' 'Call the subagent tool exactly once with agentScope "user", agent "p1-leaf30" and task "go", then quote the tool result verbatim.'; p1_utool p1-mid30 fxcli.cli.json "$(p1_fxjson sleeper 30000 1)"
  p1_uagent p1-leaf30 'tools: [fxcli]' "Call the fxcli tool once with args [\"$m\"], then reply DONE30."; p1_utool p1-leaf30 fxcli.cli.json "$(p1_fxjson sleeper 30000 1)"
  tmp0=$(p1_n_tmp)
  set -m
  ( P1_RUN=p1_pi_exec p1_top p1-mid30 'go' ) &
  PP=$!
  set +m
  seen=""; for i in $(seq 1 150); do seen=$(pgrep -f "[s]leeper $m" | head -1); [ -n "$seen" ] && break; sleep 1; done
  tree=$(p1_tree $PP | tr '\n' ' ')
  guards=0; for p in $tree; do case "$(ps -o command= -p $p)" in pi|pi\ *|*/bin/pi\ *) guards=$((guards+1));; esac; done
  b0=$(p1_n_budget $PP)
  sleep 1
  kill -$sig $PP
  alive=yes; left=""; bud=1; sl=1
  for i in $(seq 1 30); do
    sleep 1
    p1_alive $PP && alive=yes || alive=no
    left=""; for p in $tree; do p1_alive $p && left="$left $p"; done
    sl=$(pgrep -f "[s]leeper $m" | wc -l | tr -d ' '); bud=$(p1_n_budget $PP)
    [ "$alive" = no ] && [ -z "$left" ] && [ "$sl" = 0 ] && [ "$bud" = 0 ] && [ "$(p1_n_tmp)" -le "$tmp0" ] && break
  done
  if [ -n "$seen" ] && [ "$guards" -ge 2 ] && [ "$b0" = 1 ] && [ "$alive" = no ] && [ -z "$left" ] && [ "$sl" = 0 ] && [ "$bud" = 0 ] && [ "$(p1_n_tmp)" -le "$tmp0" ]; then echo "PASS 30 nested-parent-death $sig"; else echo "FAIL 30 nested-parent-death $sig: sleeper-seen=[$seen] child-pis-in-tree=$guards budget-dirs-before=$b0 parent-alive=$alive survivors=[$left] sleepers=$sl budget-dirs-after=$bud tmp=$(p1_n_tmp)/$tmp0"; fi
  kill -KILL $PP 2>/dev/null; wait $PP 2>/dev/null; pkill -f "[s]leeper $m"
  p1_cleanup; sleep 2
done
```

Expected: `PASS 30 nested-parent-death INT`, `TERM`, `HUP`, `KILL`. `guards >= 2` and `budget-dirs-before=1` are the positive controls (a real two-level tree with a coordinator existed before the signal). Do not run other pi sessions while this runs.

### 31. Orchestrator skill end to end inside a subagent (§2, §5, skills)

A depth-1 agent with `tools: [subagent, read]` (`read` is how the model loads a skill) and `skills: [p1-orch31]`. The user skill tells it to dispatch two depth-0 recon agents (`p1-reca31`, `p1-recb31`, replying `ALPHA31` and `BRAVO31`) in one call and reply `MERGED31: <first>+<second>`. The task text does not mention the merge format, so the merged line proves the skill was followed; both tokens prove both leaves ran, and the mid finished `ok`.

```sh
source /tmp/p1-lib.sh; p1_setup
mkdir -p "$A/skills/p1-orch31"
cat > "$A/skills/p1-orch31/SKILL.md" <<'EOT'
---
name: p1-orch31
description: Run the two-recon workflow. Use when asked to run the p1-orch31 workflow.
---
1. Call the subagent tool exactly once with agentScope "user" and two tasks in the same call: agent "p1-reca31" with task "go", and agent "p1-recb31" with task "go".
2. Reply with exactly one line of the form MERGED31: <reply of p1-reca31>+<reply of p1-recb31>, using the words the two agents returned, and nothing else.
EOT
p1_leaf p1-reca31 'tools: []' ALPHA31
p1_leaf p1-recb31 'tools: []' BRAVO31
p1_mid p1-orch31 read 'skills: [p1-orch31]'
p1_peak_start peak.txt p1_n_guards
p1_top p1-orch31 'Run the p1-orch31 workflow using the p1-orch31 skill and report its result.'
p1_peak_stop
p1_details out.jsonl 'd.results[0].status+"\n"+d.results[0].retainedText' > res.txt
st=$(head -1 res.txt); merged=$(p1_has res.txt 'MERGED31: (ALPHA31\+BRAVO31|BRAVO31\+ALPHA31)'); peak=$(cat peak.txt)
if [ "$st" = ok ] && [ "$merged" = true ] && [ "$peak" -ge 2 ]; then echo "PASS 31 orchestrator-skill"; else echo "FAIL 31 orchestrator-skill: status=$st merged-line=$merged peak-child-pis=$peak"; sed -n 1,12p res.txt; fi
p1_cleanup
```

Expected: `PASS 31 orchestrator-skill`. The name of the orchestrator agent `p1-orch31` equals the skill name only for readability; the skill is found through the agent's `skills:` list.

### 32. Non-opt-in agents are unchanged (§1, §2)

Without `depth` nothing changes: an agent holding `subagent` but no `depth` is quarantined at session start with the depth consistency message and refused at dispatch (nothing spawned), while plain agents run and need no budget coordinator (no `pi-sb-*` directory is ever created, sampled while the run lasts). Run once with `maxDepth` 1 and once with `maxDepth` 0 in the configuration.

```sh
source /tmp/p1-lib.sh
for cfg in '{"maxDepth":1}' '{"maxDepth":0}'; do
  p1_setup; mkdir -p "$A/extensions"; echo "$cfg" > "$A/extensions/subagent.json"
  p1_uagent p1-nodepth32 'tools: [subagent]' 'Do the task.'
  p1_leaf p1-plain32 'tools: []' PLAINTOK32
  bud0=$(p1_n_budget)
  p1_peak_start bpeak.txt p1_n_budget
  p1_pi --tools subagent 'Call the subagent tool twice, one after the other, each with agentScope "user" and one task "go": first agent "p1-nodepth32", then agent "p1-plain32". Continue even if a call is refused. Then reply DONE.' >out.jsonl 2>err.txt
  sleep 1; p1_peak_stop
  q=$(p1_has err.txt 'quarantined agent "p1-nodepth32"'); why=$(p1_has err.txt 'tool "subagent" \(the dispatcher\) requires depth above 0')
  r=$(p1_result out.jsonl); case "$r" in *"refusing the whole dispatch before spawning anything"*"requires depth above 0"*) ref=yes;; *) ref=no;; esac
  lens=$(p1_details out.jsonl 'd.results.length' | paste -sd, -); plain=$(p1_details out.jsonl 'd.results.map(r=>r.status+":"+r.retainedText.trim()).join()' | tail -1)
  if [ "$q" = true ] && [ "$why" = true ] && [ "$ref" = yes ] && [ "$lens" = 0,1 ] && [ "$plain" = ok:PLAINTOK32 ] && [ "$(cat bpeak.txt)" -le "$bud0" ]; then echo "PASS 32 non-opt-in $cfg"; else echo "FAIL 32 non-opt-in $cfg: quarantined=$q reason=$why refused=$ref results=$lens plain=[$plain] budget-dir-peak=$(cat bpeak.txt)/$bud0"; fi
  p1_cleanup
done
```

Expected: `PASS 32 non-opt-in {"maxDepth":1}` and `PASS 32 non-opt-in {"maxDepth":0}`. Re-run checks 2, 5 and 19 after this step as well: the dispatcher is now a classified tool, so they exercise the scaffold cross-list rules against it.

### 33. Doc-derived nested agents (run after changing the nesting docs)

A real model builds a working nested orchestrator and leaf pair from the nesting docs alone. Set `P1_NEST_DOCS` to the path of the user documentation file that describes nested dispatch (`extensions/subagent/NESTING.md`); without it the check prints `SKIP`. Stage 1: the model, allowed to read only that file, writes user agent `p1-nest-mid` (an orchestrator that dispatches `p1-nest-leaf` and quotes its reply) and user agent `p1-nest-leaf` (replies exactly `NESTDOC33`). Stage 2: `p1-nest-mid` is dispatched by the top-level session. It must finish `ok`, the leaf token must come back through both levels, the sampler must see at least two child pis at once, and neither agent may hold `bash`.

```sh
source /tmp/p1-lib.sh
if [ -z "$P1_NEST_DOCS" ] || [ ! -f "$P1_NEST_DOCS" ]; then echo "SKIP 33 doc-derived nesting: set P1_NEST_DOCS to the nesting user docs (run in the docs step)"; else
p1_setup
p1_pi --tools read,write "Using ONLY the documentation in $P1_NEST_DOCS (do not read any other file, and do not read any existing agent), create two user agents under $A/agents, writing every file with the write tool exactly where the documentation says it belongs. Agent p1-nest-mid: description 'nested docs check', an orchestrator that is allowed to dispatch subagents, whose instructions say: call the subagent tool exactly once with agentScope \"user\", agent \"p1-nest-leaf\" and task \"go\", then reply with the word the leaf returned and nothing else. Agent p1-nest-leaf: description 'nested docs leaf', no tools, whose instructions say: reply with exactly the word NESTDOC33 and nothing else. Both agents must use the model $DEF so that they satisfy the documented permission rule. Then reply DONE." >stage1.jsonl 2>stage1.err
p1_peak_start peak.txt p1_n_guards
p1_top p1-nest-mid 'go'
p1_peak_stop
p1_details out.jsonl 'd.results[0].status+"\n"+d.results[0].retainedText' > res.txt 2>/dev/null
st=$(head -1 res.txt); tok=$(p1_has res.txt NESTDOC33); peak=$(cat peak.txt)
bash_held=$(node -e 'const fs=require("fs"),p=process.argv[1];let h=false;for(const n of ["p1-nest-mid","p1-nest-leaf"]){try{if(/^tools:.*\bbash\b/m.test(fs.readFileSync(p+"/agents/"+n+"/AGENT.md","utf8")))h=true}catch{h=true}}process.stdout.write(String(h))' "$A")
if [ "$st" = ok ] && [ "$tok" = true ] && [ "$peak" -ge 2 ] && [ "$bash_held" = false ]; then echo "PASS 33 doc-derived nesting"; else echo "FAIL 33 doc-derived nesting: status=$st token=$tok peak-child-pis=$peak bash-held=$bash_held files=$(find "$A/agents" -type f 2>/dev/null | tr '\n' ' ')"; fi
p1_cleanup
fi
```

Expected: `PASS 33 doc-derived nesting` (or `SKIP` before the docs exist). The task text in stage 2 is only `go`: the orchestrator must have been written so that it dispatches the leaf on its own.

## Changing the verified pi version

1. Check the installed version: `pi --version`.
2. Run `npm test`; fix any failures before continuing.
3. Run every manual check above and below (parent-death and checks 1 to 33); all must pass.
4. Set `VERIFIED_PI_VERSION` in `extensions/subagent/index.ts` to the new version.
5. Update the version mentions that state what was verified: `tests/README.md` (the `live/` row of the layout table, "verified X") and the `VERIFIED_PI_VERSION` mentions in the extension docs. Leave historical appendix measurements (0.85.x) as they are.
6. Re-run `npm test` once more.

## Cleanup

After all checks, `ls -d $TMPDIR/p1-agentdir.* $TMPDIR/p1-proj.* $TMPDIR/p3-outside.* $TMPDIR/p1-cli.* $TMPDIR/pi-subagent-* $TMPDIR/pi-sb-* /tmp/pi-sb-* 2>/dev/null || echo clean` must print `clean`. Then check that no process of the nested checks is left (`pgrep -f '[s]leeper [0-9]{6}' || echo clean`; `pgrep -f 'parent-guard\.ts' || echo clean`), and run `rm /tmp/p1-lib.sh` (and `rm -f /tmp/repro.sh`, the old parent-death script). Run the parent-death checks and all numbered checks after every major change, not only when changing the verified pi version.
