#!/usr/bin/env bash
set -euo pipefail
unset XIEGENT_LANGUAGE XIEGENT_UI_START
export CI=1
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
export HOME="$tmp/home" PI_CODING_AGENT_DIR="$tmp/agent" PI_LOG="$tmp/pi.log"
mkdir -p "$HOME" "$PI_CODING_AGENT_DIR" "$tmp/bin" "$tmp/private"
# Node on Windows uses USERPROFILE rather than HOME for os.homedir().
if command -v cygpath >/dev/null 2>&1; then
  export USERPROFILE="$(cygpath -m "$HOME")" XIEGENT_PRIVATE_DIR="$(cygpath -m "$tmp/private")"
else
  export USERPROFILE="$HOME" XIEGENT_PRIVATE_DIR="$tmp/private"
fi
export PATH="$tmp/bin:$PATH"
cat > "$tmp/bin/pi" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$PI_LOG"
if [ "${1:-}" = --version ]; then echo 99.0.0; fi
if [ "${1:-}" = install ]; then
  case "${SMOKE_INSTALL_EVENT:-}" in
    fail) exit 33 ;;
    change) printf '%s\n' '{"version":1,"language":"ko","concurrent":true}' > "$PI_CODING_AGENT_DIR/xiegent-ui.json" ;;
  esac
fi
FAKE
chmod +x "$tmp/bin/pi"
# Both translations must use the same named parameters. Public bootstrap has no external catalog.
node - "$REPO/scripts/get.sh" "$REPO/install.sh" "$REPO/scripts/get.ps1" <<'NODE'
const assert = require("node:assert/strict");
const fs = require("node:fs");
const seen = new Set();
for (const file of process.argv.slice(2, 4)) {
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.includes("xg_say ")) continue;
    const pair = /xg_say ([a-z-]+) "([^"]+)" "([^"]+)"/.exec(line);
    assert.ok(pair, "missing bilingual pair: " + line);
    const [, key, en, ko] = pair;
    assert.ok(!seen.has(key), key);
    seen.add(key);
    const names = text => (text.match(/\$[A-Za-z_][A-Za-z_0-9]*/g) ?? []).sort();
    assert.deepEqual(names(en), names(ko), key);
    assert.doesNotMatch(en, /[가-힣]/, key);
    assert.match(ko, /[가-힣]/, key);
  }
}
assert.ok(seen.has("done") && seen.has("installed"));
assert.doesNotMatch(fs.readFileSync(process.argv[4], "utf8"), /[^\x00-\x7F]/);
NODE
assert_ui() {
  node - "$1" "$2" <<'NODE'
const fs = require("node:fs"), assert = require("node:assert/strict");
const file = require("node:path").join(process.argv[2], "xiegent-ui.json");
const stat = fs.lstatSync(file);
assert.ok(stat.isFile() && !stat.isSymbolicLink());
if (process.platform !== "win32") assert.equal(stat.mode & 0o777, 0o600);
const root = JSON.parse(fs.readFileSync(file, "utf8"));
assert.equal(root.version, 1);
assert.equal(root.language, process.argv[3]);
NODE
}
# Shell validation, legacy fallback and cancellation must happen before writing the target.
(
  export PI_CODING_AGENT_DIR="$tmp/invalid-agent" PI="$tmp/bin/pi"
  if XIEGENT_LANGUAGE=fr bash "$REPO/install.sh" > "$tmp/refused-ui.log" 2>&1; then exit 1; fi
  [ ! -e "$PI_CODING_AGENT_DIR" ]
  if SMOKE_INSTALL_EVENT=fail XIEGENT_LANGUAGE=en bash "$REPO/install.sh" > "$tmp/failed.log" 2>&1; then exit 1; fi
  [ ! -e "$PI_CODING_AGENT_DIR/xiegent-ui.json" ]
  [ "$(bash "$REPO/scripts/get.sh" --xiegent-ui-probe)" = ko:missing ]
  # The next run reads as Korean, so the failed run must say how to keep the English choice.
  grep -q 'Rerun with XIEGENT_LANGUAGE=en' "$tmp/failed.log"
  if grep -q 'XIEGENT_LANGUAGE=en' "$tmp/refused-ui.log"; then exit 1; fi
  # An existing legacy installation has config links but no UI file. It is not a first install.
  if SMOKE_INSTALL_EVENT=fail XIEGENT_LANGUAGE=en bash "$REPO/install.sh" > "$tmp/reinstall.log" 2>&1; then exit 1; fi
  if grep -q 'Rerun with XIEGENT_LANGUAGE=en' "$tmp/reinstall.log"; then exit 1; fi
  export PI_CODING_AGENT_DIR="$tmp/unsafe-agent"
  mkdir -p "$PI_CODING_AGENT_DIR"
  ui="$PI_CODING_AGENT_DIR/xiegent-ui.json"
  printf '%s' 'not-json' > "$ui"
  if XIEGENT_LANGUAGE=en bash "$REPO/install.sh" > "$tmp/refused-ui.log" 2>&1; then exit 1; fi
  [ "$(cat "$ui")" = not-json ]
  [ ! -e "$PI_CODING_AGENT_DIR/models.json" ]
  mv "$ui" "$tmp/ui-source"
  printf '%s' '{"version":1,"language":"ko"}' > "$tmp/ui-source"
  MSYS=winsymlinks:nativestrict ln -s "$tmp/ui-source" "$ui"
  if XIEGENT_LANGUAGE=en bash "$REPO/install.sh" > "$tmp/refused-ui.log" 2>&1; then exit 1; fi
  [ -L "$ui" ]
  [ "$(cat "$tmp/ui-source")" = '{"version":1,"language":"ko"}' ]
  export PI_CODING_AGENT_DIR="$tmp/concurrent-agent"
  if SMOKE_INSTALL_EVENT=change XIEGENT_LANGUAGE=en bash "$REPO/install.sh" > "$tmp/concurrent.log" 2>&1; then exit 1; fi
  grep -Fq 'could not save xiegent-ui.json' "$tmp/concurrent.log"
  grep -Fq '"concurrent":true' "$PI_CODING_AGENT_DIR/xiegent-ui.json"
  if grep -Fq 'done.' "$tmp/concurrent.log"; then exit 1; fi
)
: > "$PI_LOG"
for run in 1 2; do
  PI="$tmp/bin/pi" bash "$REPO/install.sh" > "$tmp/run-$run.log"
  grep -Fq '설치가 끝났습니다.' "$tmp/run-$run.log"
done
assert_ui "$PI_CODING_AGENT_DIR" ko
for file in xiegent-task.json APPEND_SYSTEM.md xiegent-memory.json xiegent-clarify.json; do
  [ -L "$PI_CODING_AGENT_DIR/$file" ]
  [ "$(readlink "$PI_CODING_AGENT_DIR/$file")" = "$REPO/config/$file" ]
  grep -Fq "확인    $PI_CODING_AGENT_DIR/$file" "$tmp/run-2.log"
done
[ -f "$PI_CODING_AGENT_DIR/models.json" ]
[ -f "$HOME/CLAUDE.md" ] && [ ! -L "$HOME/CLAUDE.md" ]
cmp -s "$REPO/config/CLAUDE.md" "$HOME/CLAUDE.md"
grep -Fq "유지    " "$tmp/run-2.log"
[ -f "$PI_CODING_AGENT_DIR/mcp.json" ] && [ ! -L "$PI_CODING_AGENT_DIR/mcp.json" ]
[ -f "$PI_CODING_AGENT_DIR/settings.json" ] && [ ! -L "$PI_CODING_AGENT_DIR/settings.json" ]
if command -v cygpath >/dev/null 2>&1; then
  agent_host="$(cygpath -m "$PI_CODING_AGENT_DIR")"
else
  agent_host="$PI_CODING_AGENT_DIR"
fi
node - "$agent_host" <<'NODE'
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const agentDir = process.argv[2];
const mcpPath = path.join(agentDir, "mcp.json");
const mcp = JSON.parse(fs.readFileSync(mcpPath, "utf8"));
assert.ok(mcp.mcpServers && mcp.mcpServers["context-mode"], "mcp.json missing context-mode");
assert.equal("csearch" in mcp.mcpServers, false, "mcp.json must not include csearch");
if (process.platform !== "win32") {
  assert.equal(fs.lstatSync(mcpPath).mode & 0o777, 0o600, "mcp.json must be 0600");
}
const settings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"));
assert.equal(settings.defaultThinkingLevel, "high");
assert.equal(settings.compaction?.thresholdPercent, 60);
assert.equal("defaultProvider" in settings, false);
assert.equal("defaultModel" in settings, false);
assert.equal("enabledModels" in settings, false);
const task = JSON.parse(fs.readFileSync(path.join(agentDir, "xiegent-task.json"), "utf8"));
assert.ok(task.categories?.writing, "xiegent-task.json missing categories.writing");
assert.ok(task.categories?.multimodal, "xiegent-task.json missing categories.multimodal");
assert.equal(task.maxEffortTimeoutMinutes, 30);
assert.equal("providerPackages" in task, false);
NODE
[ "$(grep -Fxc "install $REPO" "$PI_LOG")" -eq 2 ]
# Run 3: no PI_CODING_AGENT_DIR, and HOME differs from USERPROFILE (a Git Bash user with a custom HOME).
# pi finds its agent folder through Node's os.homedir() (USERPROFILE on Windows), so the links must land there.
mkdir -p "$tmp/home3" "$tmp/profile3"
(
  unset PI_CODING_AGENT_DIR
  export HOME="$tmp/home3"
  if command -v cygpath >/dev/null 2>&1; then export USERPROFILE="$(cygpath -m "$tmp/profile3")"; else export USERPROFILE="$tmp/profile3"; fi
  homedir="$(node -p 'require("os").homedir().replace(/\\/g, "/")')"
  agent="$(node -p 'require("path").join(require("os").homedir(), ".pi", "agent").replace(/\\/g, "/")')"
  PI="$tmp/bin/pi" bash "$REPO/install.sh" > "$tmp/run-3.log"
  grep -Fq '설치가 끝났습니다.' "$tmp/run-3.log"
  for file in xiegent-task.json APPEND_SYSTEM.md xiegent-memory.json xiegent-clarify.json; do
    [ -L "$agent/$file" ] || { echo "run 3: $file is not linked in the agent folder pi reads ($agent)" >&2; exit 1; }
    [ "$(readlink "$agent/$file")" = "$REPO/config/$file" ]
  done
  [ -f "$homedir/CLAUDE.md" ] && [ ! -L "$homedir/CLAUDE.md" ] || { echo "run 3: CLAUDE.md missing in os.homedir() ($homedir)" >&2; exit 1; }
  cmp -s "$REPO/config/CLAUDE.md" "$homedir/CLAUDE.md"
  if command -v cygpath >/dev/null 2>&1; then
    [ ! -e "$tmp/home3/CLAUDE.md" ] || { echo "run 3: CLAUDE.md should not be written to HOME when USERPROFILE differs" >&2; exit 1; }
  fi
  assert_ui "$agent" ko
  [ -f "$agent/mcp.json" ] && [ -f "$agent/settings.json" ]
)
# get.sh (one-line install). The source is a local clone of this repo, so nothing touches the network.
# The target folder has a space in its path; PI is unset so the fake pi on PATH is auto-detected.
git clone --quiet "$REPO" "$tmp/upstream"
ugit() { git -C "$tmp/upstream" -c user.name=smoke -c user.email=smoke@example.invalid -c commit.gpgsign=false -c core.autocrlf=false "$@"; }
ugit checkout --quiet -B smoke
unset XIEGENT_PRIVATE_REPO
export XIEGENT_SOURCE="$tmp/upstream" XIEGENT_REF=smoke
target="$tmp/space home/xiegent-pi"
get() { env -u PI bash "$REPO/scripts/get.sh"; }
: > "$PI_LOG"
# English bootstrap, unchanged reinstall, explicit switch to Korean. Never use a real pi.
(
  export PI_CODING_AGENT_DIR="$tmp/english agent" XIEGENT_DIR="$tmp/english source"
  if XIEGENT_LANGUAGE=invalid get > "$tmp/bad-get.log" 2>&1; then exit 1; fi
  [ ! -e "$XIEGENT_DIR" ]
  [ ! -e "$PI_CODING_AGENT_DIR" ]
  [ "$(bash "$REPO/scripts/get.sh" --xiegent-ui-probe)" = ask:missing ]
  if bash "$REPO/scripts/get.sh" --xiegent-choice en changed > "$tmp/changed-get.log" 2>&1; then exit 1; fi
  [ ! -e "$XIEGENT_DIR" ]
  [ ! -e "$PI_CODING_AGENT_DIR" ]
  XIEGENT_LANGUAGE=en get > "$tmp/en-install.log"
  grep -Fq 'done. Log in' "$tmp/en-install.log"
  grep -Fq 'Installation complete.' "$tmp/en-install.log"
  if grep -Fq '설치가 끝났습니다.' "$tmp/en-install.log"; then exit 1; fi
  assert_ui "$PI_CODING_AGENT_DIR" en
  ui="$PI_CODING_AGENT_DIR/xiegent-ui.json"
  printf '%s' '{"version":1,"language":"en","custom":{"n":42}}' > "$ui"
  cp "$ui" "$tmp/english-original"
  # Pipe input is not a language selection. The saved value must win.
  printf 'ko\n' | get > "$tmp/en-update.log"
  grep -Fq 'Updating ' "$tmp/en-update.log"
  grep -Fq 'done. Log in' "$tmp/en-update.log"
  cmp "$ui" "$tmp/english-original"
  XIEGENT_LANGUAGE=ko PI="$tmp/bin/pi" bash "$REPO/install.sh" > "$tmp/ko-update.log"
  grep -Fq '설치가 끝났습니다.' "$tmp/ko-update.log"
  assert_ui "$PI_CODING_AGENT_DIR" ko
  grep -Fq '"n": 42' "$ui"
)
# Exercise the actual controlling terminal with a downloaded (piped) bootstrap.
if [ "$(uname -s)" = Linux ] && command -v script >/dev/null && command -v timeout >/dev/null; then
  (
    export REPO PI="$tmp/bin/pi" PI_CODING_AGENT_DIR="$tmp/interactive agent" XIEGENT_DIR="$tmp/interactive source"
    unset CI
    if printf 'q\n' | timeout 20 script -qec 'cat "$REPO/scripts/get.sh" | bash' /dev/null > "$tmp/cancel.log"; then exit 1; fi
    grep -Fq '1) English' "$tmp/cancel.log"
    [ ! -e "$XIEGENT_DIR" ]
    [ ! -e "$PI_CODING_AGENT_DIR" ]
    printf '1\n' | timeout 45 script -qec 'cat "$REPO/scripts/get.sh" | bash' /dev/null > "$tmp/interactive.log"
    [ "$(grep -Fo '1) English' "$tmp/interactive.log" | wc -l)" -eq 1 ]
    grep -Fq 'done. Log in' "$tmp/interactive.log"
    assert_ui "$PI_CODING_AGENT_DIR" en
    timeout 45 script -qec 'bash "$REPO/install.sh"' /dev/null </dev/null > "$tmp/interactive-update.log"
    if grep -Fq '1) English' "$tmp/interactive-update.log"; then exit 1; fi
  )
fi
: > "$PI_LOG"
# An installed but too-old Node must be rejected by the bootstrap before clone or install.
mkdir -p "$tmp/old-node"
cat > "$tmp/old-node/node" <<'FAKE'
#!/bin/sh
[ "$#" -eq 1 ] && [ "$1" = --version ] || exit 99
printf '%s\\n' v22.18.9
FAKE
chmod +x "$tmp/old-node/node"
if PATH="$tmp/old-node:$PATH" XIEGENT_DIR="$tmp/too-old" get > "$tmp/old.log" 2> "$tmp/old.err"; then
  echo "get.sh should have refused an unsupported Node" >&2
  exit 1
fi
grep -Fq 'Node.js 22.19.0 이상' "$tmp/old.err"
[ ! -e "$tmp/too-old" ] && [ ! -s "$PI_LOG" ]
XIEGENT_DIR="$target" get > "$tmp/get-1.log"
grep -Fq '설치가 끝났습니다.' "$tmp/get-1.log"
grep -Fq '/skill:xiegent-setup' "$tmp/get-1.log"
[ "$(git -C "$target" rev-parse HEAD)" = "$(git -C "$tmp/upstream" rev-parse HEAD)" ]
[ "$(grep -Fxc "install $target" "$PI_LOG")" -eq 1 ]
# Update: a new upstream commit arrives by fast-forward.
echo update > "$tmp/upstream/smoke-update.txt"
ugit add smoke-update.txt
ugit commit --quiet -m update
XIEGENT_DIR="$target" get > "$tmp/get-2.log"
grep -Fq '설치가 끝났습니다.' "$tmp/get-2.log"
[ "$(cat "$target/smoke-update.txt")" = update ]
[ "$(git -C "$target" rev-parse HEAD)" = "$(git -C "$tmp/upstream" rev-parse HEAD)" ]
# Refusals exit 1, say why on stderr, and leave the folder as it was.
expect_refusal() { # <folder> <stderr text>
  local rc=0
  XIEGENT_DIR="$1" get > "$tmp/refused.log" 2> "$tmp/refused.err" || rc=$?
  [ "$rc" -eq 1 ] || { echo "get.sh should have refused (exit 1, got $rc): $2" >&2; exit 1; }
  grep -Fq "$2" "$tmp/refused.err" || { echo "get.sh refused without saying '$2'" >&2; cat "$tmp/refused.err" >&2; exit 1; }
  if grep -Fq '설치가 끝났습니다.' "$tmp/refused.log"; then exit 1; fi
}
before="$(git -C "$target" rev-parse HEAD)"
echo more > "$tmp/upstream/smoke-more.txt"
ugit add smoke-more.txt
ugit commit --quiet -m more
echo local >> "$target/README.md"
expect_refusal "$target" '커밋하지 않은 변경'
[ "$(tail -n 1 "$target/README.md")" = local ]
[ "$(git -C "$target" rev-parse HEAD)" = "$before" ]
git -C "$target" checkout --quiet -- README.md
echo mine > "$target/local-notes.txt"
expect_refusal "$target" '커밋하지 않은 변경'
[ "$(cat "$target/local-notes.txt")" = mine ]
[ "$(git -C "$target" rev-parse HEAD)" = "$before" ]
rm "$target/local-notes.txt"
XIEGENT_DIR="$target" get > "$tmp/get-3.log"
[ "$(git -C "$target" rev-parse HEAD)" = "$(git -C "$tmp/upstream" rev-parse HEAD)" ]
# Even an ignored user file must not be overwritten when the upstream starts tracking it.
mkdir -p "$target/.git/info"
printf '\n/smoke-ignored.txt\n' >> "$target/.git/info/exclude"
echo mine > "$target/smoke-ignored.txt"
echo upstream > "$tmp/upstream/smoke-ignored.txt"
ugit add smoke-ignored.txt
ugit commit --quiet -m ignored-collision
expect_refusal "$target" 'fast-forward'
[ "$(cat "$target/smoke-ignored.txt")" = mine ]
rm "$target/smoke-ignored.txt"
# Diverged history: a local commit and a new upstream commit cannot fast-forward.
git -C "$target" -c user.name=smoke -c user.email=smoke@example.invalid -c commit.gpgsign=false commit --quiet --allow-empty -m local
local_head="$(git -C "$target" rev-parse HEAD)"
ugit commit --quiet --allow-empty -m diverge
expect_refusal "$target" 'fast-forward'
[ "$(git -C "$target" rev-parse HEAD)" = "$local_head" ]
# A folder that exists but is not a git repository, and a repository with another remote.
mkdir -p "$tmp/plain"
expect_refusal "$tmp/plain" 'git 저장소가 아닙니다'
[ -z "$(ls -A "$tmp/plain")" ]
echo mine > "$tmp/plain/mine.txt"
expect_refusal "$tmp/plain" 'git 저장소가 아닙니다'
[ "$(cat "$tmp/plain/mine.txt")" = mine ] && [ "$(ls "$tmp/plain")" = mine.txt ]
git init --quiet "$tmp/other"
if XIEGENT_DIR="$target" XIEGENT_SOURCE="$tmp/other" get > /dev/null 2> "$tmp/other.err"; then echo "get.sh should have refused a different remote" >&2; exit 1; fi
grep -Fq '다른 원격' "$tmp/other.err"
[ "$(git -C "$target" rev-parse HEAD)" = "$local_head" ]
# A separate local repository named upstream.git is not the same as upstream.
git init --quiet "$tmp/upstream.git"
XIEGENT_SOURCE="$tmp/upstream.git" expect_refusal "$target" '다른 원격'
# On Windows, run the documented file entry in 5.1 with no access to real pi settings.
if command -v cygpath >/dev/null && command -v powershell.exe >/dev/null; then
  # Run from the temp folder: PowerShell writes Microsoft/Windows/PowerShell/ModuleAnalysisCache under the current folder when LOCALAPPDATA is empty.
  (cd "$tmp" && XIEGENT_DIR="$tmp/windows ps/xiegent-pi" PI=pi powershell.exe -NoProfile -File "$(cygpath -w "$REPO/scripts/get.ps1")" > "$tmp/ps.log")
  [ -d "$tmp/windows ps/xiegent-pi/.git" ]
  # Redirected Windows PowerShell 5.1 output can use a legacy code page.
  grep -Fq '/skill:xiegent-setup' "$tmp/ps.log"
  assert_ui "$PI_CODING_AGENT_DIR" ko
fi
# A missing pi fails before anything is cloned.
if XIEGENT_DIR="$tmp/nopi" PI=no-such-pi-for-smoke bash "$REPO/scripts/get.sh" > /dev/null 2> "$tmp/nopi.err"; then echo "get.sh should have failed without pi" >&2; exit 1; fi
grep -Fq 'no-such-pi-for-smoke' "$tmp/nopi.err"
[ ! -e "$tmp/nopi" ]
# Pi-Bolt alone is not picked without PI=pi-bolt: get.sh stops before cloning and names the official pi install.
mkdir -p "$tmp/boltonly"
for tool in git node; do printf '#!/bin/sh\nexec "%s" "$@"\n' "$(command -v "$tool")" > "$tmp/boltonly/$tool"; done
printf '#!/bin/sh\necho 1.7.0\n' > "$tmp/boltonly/pi-bolt"
chmod +x "$tmp/boltonly/git" "$tmp/boltonly/node" "$tmp/boltonly/pi-bolt"
# PATH holds only this folder, so no pi installed on the machine (e.g. /usr/bin/pi) is found; get.sh uses only shell builtins before it stops.
if env -u PI PATH="$tmp/boltonly" XIEGENT_DIR="$tmp/boltonly-dir" "$BASH" "$REPO/scripts/get.sh" > /dev/null 2> "$tmp/boltonly.err"; then echo "get.sh should not pick pi-bolt without PI=pi-bolt" >&2; exit 1; fi
grep -Fq '@earendil-works/pi-coding-agent' "$tmp/boltonly.err"
grep -Fq 'PI=pi-bolt' "$tmp/boltonly.err"
[ ! -e "$tmp/boltonly-dir" ]
echo "install smoke passed"
