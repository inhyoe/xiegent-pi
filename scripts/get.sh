#!/usr/bin/env bash
# One-line install and update for xiegent-pi:
#   curl -fsSL https://raw.githubusercontent.com/inhyoe/xiegent-pi/main/scripts/get.sh | bash
# Run it again to update. Optional environment: XIEGENT_DIR (default ~/xiegent-pi), XIEGENT_SOURCE (git URL or local path),
# XIEGENT_REF (default main), XIEGENT_PRIVATE_REPO (cloned into ~/.xiegent/memory only when that folder is missing), PI.
# XIEGENT_LANGUAGE=en or ko selects the UI; otherwise reuse the saved choice or prompt once.
# All work starts on the last line, so a download cut short never runs half a script.
# The bootstrap is also sourced by install.sh, with --xiegent-install-functions.
# Keep it self-contained: curl | bash has no checkout or helper scripts yet.
xg_say() {
	# Pair messages at their call site so the piped bootstrap needs no catalog download.
	local id="$1"
	shift
	if [ -z "${1:-}" ] || [ -z "${2:-}" ]; then printf 'Missing translation: %s\n' "$id" >&2; return 1; fi
	case "${xg_language:-}" in
		en) printf '%s\n' "$1" ;;
		ko) printf '%s\n' "$2" ;;
		*) printf '%s / %s\n' "$1" "$2" ;;
	esac
}

xg_requested_language() {
	xg_language="${XIEGENT_LANGUAGE-}"
	case "${XIEGENT_LANGUAGE-en}" in
		en|ko) ;;
		*) xg_say invalid-language "Error: XIEGENT_LANGUAGE must be en or ko." "오류: XIEGENT_LANGUAGE는 en 또는 ko여야 합니다." >&2; exit 1 ;;
	esac
}

xg_check_node() {
	local node_version
	# get.sh also runs piped from a downloaded file, before package.json is present.
	# Keep this check in sync with the package and the locked Pi SDK.
	if ! command -v node >/dev/null 2>&1; then
		xg_say node-missing "Error: install Node.js 22.19.0 or newer from https://nodejs.org." "오류: node가 없습니다. Node.js 22.19.0 이상을 https://nodejs.org 에서 설치하세요." >&2; return 1
	elif ! node_version="$(node --version 2>/dev/null)" \
	  || ! [[ "${node_version%$'\r'}" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] \
	  || (( BASH_REMATCH[1] < 22 || (BASH_REMATCH[1] == 22 && BASH_REMATCH[2] < 19) )); then
		xg_say node-version "Error: Node.js 22.19.0 or newer is required. Check node --version." "오류: Node.js 22.19.0 이상이 필요합니다. node --version으로 현재 버전을 확인하세요." >&2; return 1
	fi
}

xg_choose_language() {
	# Output only a closed enum and a hash, never the person's settings.
	# The first read precedes the checkout. Match the snapshot in shared/ui-language.ts,
	# which verifies it again before saving at the end of install.sh.
	local state saved choice agent
	agent="${PI_CODING_AGENT_DIR:-}"
	if [ -n "$agent" ] && command -v cygpath >/dev/null 2>&1; then agent="$(cygpath -m "$agent")"; fi
	if ! state="$(node - "$agent" <<'NODE'
const fs = require("node:fs"), path = require("node:path"), os = require("node:os"), crypto = require("node:crypto");
try {
	const dir = process.argv[2] || path.join(os.homedir(), ".pi", "agent");
	const file = path.join(dir, "xiegent-ui.json");
	const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
	if (!stat) {
		const existing = ["xiegent-task.json", "xiegent-memory.json", "xiegent-clarify.json"].some(
			name => fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false }));
		console.log((existing ? "ko" : "ask") + ":missing");
	} else {
		if (!stat.isFile() || stat.nlink !== 1n || stat.size > 1_048_576n) throw new Error();
		const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
		try {
			const identity = s => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":") + ":";
			if (identity(fs.fstatSync(fd, { bigint: true })) !== identity(stat)) throw new Error();
			const bytes = Buffer.alloc(Number(stat.size));
			if (fs.readSync(fd, bytes) !== bytes.length || identity(fs.fstatSync(fd, { bigint: true })) !== identity(stat)) throw new Error();
			const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
			if (data?.version !== 1 || !["en", "ko"].includes(data.language)) throw new Error();
			if (identity(fs.lstatSync(file, { bigint: true })) !== identity(stat)) throw new Error();
			console.log(data.language + ":" + crypto.createHash("sha256").update(identity(stat)).update(bytes).digest("hex"));
		} finally { fs.closeSync(fd); }
	}
} catch { process.exitCode = 1; }
NODE
)"; then
		xg_say bad-ui "Error: cannot safely read xiegent-ui.json. Check the file and retry." "오류: xiegent-ui.json을 안전하게 읽지 못했습니다. 파일을 확인하세요." >&2
		exit 1
	fi
	state="${state%$'\r'}"
	saved="${state%%:*}"; xg_fingerprint="${state#*:}"
	if [[ ! "$state" =~ ^(en|ko|ask):(missing|[a-f0-9]{64})$ ]] || [ "${XIEGENT_UI_START-$xg_fingerprint}" != "$xg_fingerprint" ]; then
		xg_say ui-changed "Error: UI settings changed. Retry without overwriting them." "오류: 화면 설정이 변경되어 덮어쓰지 않았습니다. 다시 실행하세요." >&2
		exit 1
	fi
	if [ -z "$xg_language" ]; then xg_language="$saved"; fi
	[ "${1:-}" = probe ] && return 0
	if [ "$xg_language" = ask ]; then
		xg_language=ko
		# Never consume stdin: it can still contain the downloaded script or piped data.
		if [ -z "${CI:-}" ] && [ -t 2 ] && { : </dev/tty; } 2>/dev/null; then
			while :; do
				printf '%s' 'Xiegent: 1) English  2) 한국어  q) Cancel/취소 > ' >&2
				IFS= read -r choice </dev/tty || exit 1
				case "$choice" in
					1|en|EN|English|english) xg_language=en; break ;;
					2|ko|KO|한국어) break ;;
					q|Q|cancel|Cancel|취소) exit 1 ;;
				esac
			done
		fi
	fi
}

main() {
	set -euo pipefail
	export GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=Never GH_PROMPT_DISABLED=1
	local dir="${XIEGENT_DIR:-$HOME/xiegent-pi}"
	local source="${XIEGENT_SOURCE:-https://github.com/inhyoe/xiegent-pi.git}"
	local ref="${XIEGENT_REF:-main}"

	local xg_language xg_fingerprint
	if [ "${1:-}" = --xiegent-choice ]; then
		export XIEGENT_LANGUAGE="${2:-}" XIEGENT_UI_START="${3:-}"
	fi
	xg_requested_language
	local missing=0
	if ! command -v git >/dev/null 2>&1; then
		xg_say git-missing "Error: install Git from https://git-scm.com/downloads." "오류: git이 없습니다. https://git-scm.com/downloads 에서 설치하세요." >&2; missing=1
	fi
	xg_check_node || missing=1
	# Official pi is the default. Pi-Bolt only runs when PI=pi-bolt is given; it is never picked on its own.
	local pi="${PI:-}"
	if [ -z "$pi" ]; then
		if command -v pi >/dev/null 2>&1; then pi=pi
		else
			xg_say pi-missing "Error: install pi using 'npm install -g @earendil-works/pi-coding-agent'. To use Pi-Bolt, rerun with PI=pi-bolt." "오류: pi가 없습니다. 'npm install -g @earendil-works/pi-coding-agent'로 공식 pi를 설치하세요. Pi-Bolt를 쓰려면 PI=pi-bolt 를 붙여 다시 실행하세요." >&2; missing=1
		fi
	elif ! command -v "$pi" >/dev/null 2>&1; then
		xg_say pi-executable "Error: PI=$pi not found. Install it or correct PI." "오류: PI=$pi 를 찾을 수 없습니다. 설치하거나 PI 값을 고치세요." >&2; missing=1
	fi
	[ "$missing" = 0 ] || exit 1

	if [ "${1:-}" = --xiegent-ui-probe ]; then
		xg_choose_language probe
		printf '%s:%s\n' "$xg_language" "$xg_fingerprint"
		return 0
	fi
	xg_choose_language

	# Only GitHub treats owner/repo case and these SSH/HTTPS spellings as equivalent.
	github_repo() {
		local name
		case "$1" in
			https://github.com/*) name=${1#https://github.com/} ;;
			git@github.com:*) name=${1#git@github.com:} ;;
			ssh://git@github.com/*) name=${1#ssh://git@github.com/} ;;
			*) return 1 ;;
		esac
		name=${name%/}; name=${name%.git}
		[[ "$name" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || return 1
		printf '%s' "$name" | tr 'A-Z' 'a-z'
	}
	same_remote() {
		local abs expected
		if [ -d "$source" ]; then
			abs="$(cd -- "$source" && pwd -P)" || return 1
			(cd -- "$dir" && [ "$origin" -ef "$abs" ])
		elif [ "$origin" = "$source" ]; then
			return 0
		else
			expected="$(github_repo "$source")" && [ "$(github_repo "$origin")" = "$expected" ]
		fi
	}

	if [ -e "$dir" ] || [ -L "$dir" ]; then
		local origin prefix changes
		if [ ! -e "$dir/.git" ] || ! prefix="$(git -C "$dir" rev-parse --show-prefix 2>/dev/null)" || [ -n "$prefix" ]; then
			xg_say not-repo "Error: $dir exists and is not a Git repository. Nothing was overwritten. Move it or set XIEGENT_DIR." "오류: $dir 가 이미 있고 git 저장소가 아닙니다. 지우거나 덮지 않았습니다. 옮기거나 XIEGENT_DIR로 다른 폴더를 지정하세요." >&2
			exit 1
		fi
		origin="$(git -C "$dir" remote get-url origin 2>/dev/null || true)"
		if [ -z "$origin" ] || ! same_remote; then
			xg_say wrong-remote "Error: $dir uses another remote. Nothing was overwritten. Set XIEGENT_DIR to a different folder." "오류: $dir 는 다른 원격의 저장소입니다. 지우거나 덮지 않았습니다. XIEGENT_DIR로 다른 폴더를 지정하세요." >&2
			exit 1
		fi
		if ! changes="$(git -C "$dir" status --porcelain --untracked-files=normal --ignore-submodules=none </dev/null)"; then
			xg_say cannot-read "Error: could not check the state of $dir. Stopping." "오류: $dir 의 변경 상태를 확인하지 못해 중단합니다." >&2
			exit 1
		fi
		if [ -n "$changes" ]; then
			xg_say dirty-tree "Error: $dir has uncommitted changes. Commit or revert them first. Nothing was changed." "오류: $dir 에 커밋하지 않은 변경이 있습니다. 커밋하거나 되돌린 뒤 다시 실행하세요. 아무것도 바꾸지 않았습니다." >&2
			exit 1
		fi
		xg_say update "Updating $dir ($ref)." "$dir 를 갱신합니다 ($ref)."
		if ! git -C "$dir" fetch --quiet -- origin "$ref" </dev/null; then
			xg_say fetch-error "Error: could not fetch $ref. Check the network and XIEGENT_REF." "오류: $ref 를 내려받지 못했습니다. 네트워크와 XIEGENT_REF를 확인하세요." >&2
			exit 1
		fi
		if ! git -C "$dir" merge-base --is-ancestor HEAD FETCH_HEAD || ! git -C "$dir" merge --ff-only --no-overwrite-ignore --quiet FETCH_HEAD </dev/null; then
			xg_say fast-forward "Error: cannot safely fast-forward $dir. Check for local commits or conflicting files." "오류: $dir 에서 안전한 fast-forward가 되지 않습니다. 로컬 커밋이나 충돌 파일을 확인한 뒤 다시 실행하세요." >&2
			exit 1
		fi
	else
		xg_say clone "Cloning $ref into $dir." "저장소($ref)를 $dir 에 받습니다."
		if ! git clone --quiet --branch "$ref" -- "$source" "$dir" </dev/null; then
			xg_say clone-error "Error: clone failed. Check the network, XIEGENT_SOURCE and XIEGENT_REF." "오류: 저장소를 받지 못했습니다. 네트워크와 XIEGENT_SOURCE, XIEGENT_REF를 확인하세요." >&2
			exit 1
		fi
	fi

	if [ -n "${XIEGENT_PRIVATE_REPO:-}" ]; then
		local private
		private="$(node -p 'require("path").join(require("os").homedir(), ".xiegent", "memory").replace(/\\/g, "/")')"
		if [ -e "$private" ] || [ -L "$private" ]; then
			xg_say private-kept "Private repository: keeping existing $private." "개인 저장소: $private 가 이미 있어 그대로 둡니다."
		else
			xg_say private-clone "Cloning the private repository into $private." "개인 저장소를 $private 에 받습니다."
			mkdir -p "$(dirname "$private")"
			local repo="$XIEGENT_PRIVATE_REPO" ok=0
			if [[ "$repo" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] && [ ! -d "$repo" ]; then
				if command -v gh >/dev/null 2>&1; then
					gh repo clone "$repo" "$private" </dev/null && ok=1
				else
					git clone --quiet "https://github.com/$repo.git" "$private" </dev/null && ok=1
				fi
			else
				git clone --quiet -- "$repo" "$private" </dev/null && ok=1
			fi
			if [ "$ok" != 1 ]; then
				xg_say private-error "Error: could not clone the private repository. Check access and XIEGENT_PRIVATE_REPO." "오류: 개인 저장소를 받지 못했습니다. 접근 권한과 XIEGENT_PRIVATE_REPO 값을 확인하세요." >&2
				exit 1
			fi
		fi
	fi

	XIEGENT_LANGUAGE="$xg_language" XIEGENT_UI_START="$xg_fingerprint" PI="$pi" bash "$dir/install.sh" </dev/null

	xg_say installed "Installation complete. Next steps:" "설치가 끝났습니다. 다음 순서로 진행하세요."
	xg_say instructions-login "1. Open $pi and sign in to your subscriptions with /login." "1. $pi 를 열고 /login 으로 가진 구독에 로그인합니다."
	xg_say instructions-reload "2. Restart $pi or run /reload." "2. $pi 를 다시 시작하거나 /reload 를 실행합니다."
	xg_say instructions-check "3. Run /skill:xiegent-setup to check your installation." "3. /skill:xiegent-setup 으로 설치 상태를 진단합니다."
	xg_say update-help "To update, run the same install command again." "업데이트는 같은 설치 명령을 다시 실행하면 됩니다."
}

if [ "${1:-}" != --xiegent-install-functions ]; then main "$@"; fi
