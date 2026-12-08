#!/usr/bin/env bash
set -euo pipefail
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
FAKE
chmod +x "$tmp/bin/pi"
for run in 1 2; do
  PI="$tmp/bin/pi" bash "$REPO/install.sh" > "$tmp/run-$run.log"
  grep -Fq 'done.' "$tmp/run-$run.log"
done
for file in xiegent-task.json APPEND_SYSTEM.md xiegent-memory.json xiegent-clarify.json; do
  [ -L "$PI_CODING_AGENT_DIR/$file" ]
  [ "$(readlink "$PI_CODING_AGENT_DIR/$file")" = "$REPO/config/$file" ]
  grep -Fq "ok      $PI_CODING_AGENT_DIR/$file" "$tmp/run-2.log"
done
[ -f "$PI_CODING_AGENT_DIR/models.json" ]
[ "$(grep -Fxc "install $REPO" "$PI_LOG")" -eq 2 ]
# Run 3: no PI_CODING_AGENT_DIR, and HOME differs from USERPROFILE (a Git Bash user with a custom HOME).
# pi finds its agent folder through Node's os.homedir() (USERPROFILE on Windows), so the links must land there.
mkdir -p "$tmp/home3" "$tmp/profile3"
(
  unset PI_CODING_AGENT_DIR
  export HOME="$tmp/home3"
  if command -v cygpath >/dev/null 2>&1; then export USERPROFILE="$(cygpath -m "$tmp/profile3")"; else export USERPROFILE="$tmp/profile3"; fi
  agent="$(node -p 'require("path").join(require("os").homedir(), ".pi", "agent").replace(/\\/g, "/")')"
  PI="$tmp/bin/pi" bash "$REPO/install.sh" > "$tmp/run-3.log"
  grep -Fq 'done.' "$tmp/run-3.log"
  for file in xiegent-task.json APPEND_SYSTEM.md xiegent-memory.json xiegent-clarify.json; do
    [ -L "$agent/$file" ] || { echo "run 3: $file is not linked in the agent folder pi reads ($agent)" >&2; exit 1; }
    [ "$(readlink "$agent/$file")" = "$REPO/config/$file" ]
  done
)
echo "install smoke passed"
