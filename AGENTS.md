# Pi compatibility

This extension depends on undocumented pi behaviour. Compatibility with a pi version is established by running the unit tests and the manual checks below, both of which must pass.

## Unit tests

```sh
npm test
```

Expect 0 failures. One skipped test (§6c empty-PATH) is normal. The suite spawns real `pi -p` sessions, so working model credentials are required.

For a fast loop while editing, `npm run test:unit` runs `tests/unit` and `tests/integration` only (no real pi, no model). `pretest` does not run for `test:*` scripts, so after a fresh install run `node tests/support/setup-unit-test-deps.ts` first. See `tests/README.md` for the layout and the other scripts.

Running the suite or any manual check from inside a subagent leaves `PI_SUBAGENT_*` set in the environment. The extension then refuses to register, so the tests fail and the manual checks pass vacuously (nothing under test ran). Unset them: `env -u PI_SUBAGENT_PARENT_PID -u PI_SUBAGENT_TEMP_DIR -u PI_SUBAGENT_TAG -u PI_SUBAGENT_DIR npm test`. The helper library below does this for every `pi` it launches.

## Type check

```sh
npm run typecheck
```

Expect 0 errors. It runs two `tsc` programs: `extensions/**` (`tsconfig.json`) and `tests/**` (`tests/tsconfig.json`: strict, `erasableSyntaxOnly`, `verbatimModuleSyntax`, unused locals/parameters, and `checkJs` for the `.mjs` fixtures). The tests still run through Node's default type stripping (Node ≥ 22.18), which strips types without checking them, so only this step catches type errors. Both programs resolve `@earendil-works/*` through the symlinks the setup script creates, so run the setup script first on a fresh install. Run it after every change to `extensions/**/*.ts` or `tests/**/*.ts`, together with `npm test`. If `node_modules` was just reinstalled, run `node tests/support/setup-unit-test-deps.ts` first to restore the pi package symlinks.

## Manual checks

These run the extension against real pi and a real model, which the unit tests (they use a fake pi) cannot fully prove. Every check uses a throwaway `PI_CODING_AGENT_DIR` and project dir under `$TMPDIR`, with agents in `<tmp project>/.pi/agents` (or `<tmp agent dir>/agents` for user agents). They load this repo's extension explicitly and delete everything afterwards. Your real `~/.pi/agent/agents` and trust store are never read or written; only `auth.json`, `models.json` and the default model are copied from `~/.pi/agent`. Set `P1_ALT_MODEL` to a second available model that differs from the default (`pi --list-models`) if `anthropic/claude-haiku-4-5` isn't one; check 6 compares the two.

`p1_pi` passes `-a` (approve). Under `shared/trust.ts` that makes the throwaway project affirmatively trusted (`-a` plus pi's own trust of the cwd), which project-agent dispatch needs: without it a project agent is refused (headless, nothing can prompt). Skill resolution ignores `-a` and consults the trust store only (§2a), so a project skill stays untrusted even under `p1_pi`. `p1_pi_noa` is the same without `-a`. The default `agentScope` is `"both"` (project agents first, then user agents); the checks that use project agents pass `"project"` only to pin intent.

Helpers, shared by all checks (`p1_agent_at dir name description frontmatter body` writes `<dir>/<name>/AGENT.md`; `p1_details file js-expr` evaluates the expression with `d` = the `details` of each `subagent` `tool_execution_end`, one output line per call; `p1_text file` prints the parent's assistant text; `p1_pi_exec` is `p1_pi` with `exec`, so a backgrounded `( p1_pi_exec ... ) &` has the pi pid; the CLI helpers `p1_cli_fx`, `p1_cli_agent`, `p1_cli_tool`, `p1_fx_invocations`, `p1_fx_pid`, `p1_tree` are described before check 17):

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
p1_pi() {
  env -u PI_SUBAGENT_PARENT_PID -u PI_SUBAGENT_TEMP_DIR -u PI_SUBAGENT_TAG -u PI_SUBAGENT_DIR PI_CODING_AGENT_DIR="$A" \
    pi -p --mode json --no-session -a --no-extensions -e "$REPO/extensions/subagent/index.ts" "$@"
}
p1_pi_noa() {
  env -u PI_SUBAGENT_PARENT_PID -u PI_SUBAGENT_TEMP_DIR -u PI_SUBAGENT_TAG -u PI_SUBAGENT_DIR PI_CODING_AGENT_DIR="$A" \
    pi -p --mode json --no-session --no-extensions -e "$REPO/extensions/subagent/index.ts" "$@"
}
p1_pi_exec() {
  exec env -u PI_SUBAGENT_PARENT_PID -u PI_SUBAGENT_TEMP_DIR -u PI_SUBAGENT_TAG -u PI_SUBAGENT_DIR PI_CODING_AGENT_DIR="$A" \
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
p1_cleanup() { p1_cli_fx_stop; cd /; rm -rf "$A" "$P" "$P1_EXTRA" "$P1_FX"; P1_EXTRA=; P1_FX=; }
EOF
```

Every numbered check below (17 onward use the CLI helpers explained before check 17) starts with `source /tmp/p1-lib.sh`. The parent run is limited to `--tools subagent` or `--tools scaffold_agent`, so the parent model cannot do the work itself. Each check prints a single `PASS` or `FAIL` line. Run all of them after every major change, not only when changing the verified pi version, then do the cleanup at the end of this file.

## Parent-death cleanup

Real pi, a `sleeper` agent (tools `[bash]`) running `sleep 6007` in a throwaway project. Runs for `INT`, `TERM`, `HUP` and `KILL`. `set -m` gives the backgrounded parent its own process group; without it a non-interactive shell starts background jobs with SIGINT ignored and the `INT` case would be vacuous. The check passes only if a `sleep 6007` was seen before the signal, the parent really died, and afterwards no `sleep`, no child pi (its argv contains `parent-guard.ts`) and no new `pi-subagent-*` temp dir remain. Do not run other subagents or pi sessions while this runs: the process counts are machine-wide.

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
  kill -$sig $PP
  for i in $(seq 1 25); do
    sleep 1
    st=$(ps -o stat= -p $PP | tr -d ' '); alive=yes; case "$st" in ""|Z*) alive=no;; esac
    sl=$(( $(pgrep -f '^sleep 6007' | wc -l) )); ch=$(( $(pgrep -f 'parent-guard.ts' | wc -l) ))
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
PI_SUBAGENT_DIR="$P/.pi/agents/p1-broken" env -u PI_SUBAGENT_PARENT_PID -u PI_SUBAGENT_TEMP_DIR -u PI_SUBAGENT_TAG PI_CODING_AGENT_DIR="$A" \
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

## Changing the verified pi version

1. Check the installed version: `pi --version`.
2. Run `npm test`; fix any failures before continuing.
3. Run every manual check above and below (parent-death and checks 1 to 22); all must pass.
4. Set `VERIFIED_PI_VERSION` in `extensions/subagent/index.ts` to the new version.
5. Update the version mentions that state what was verified: `tests/README.md` (the `live/` row of the layout table, "verified X") and the `VERIFIED_PI_VERSION` mentions in the extension docs. Leave historical appendix measurements (0.85.x) as they are.
6. Re-run `npm test` once more.

## Cleanup

After all checks, `ls -d $TMPDIR/p1-agentdir.* $TMPDIR/p1-proj.* $TMPDIR/p3-outside.* $TMPDIR/p1-cli.* 2>/dev/null || echo clean` must print `clean`. Then run `rm /tmp/p1-lib.sh` (and `rm -f /tmp/repro.sh`, the old parent-death script). Run the parent-death checks and all numbered checks after every major change, not only when changing the verified pi version.
