#!/usr/bin/env bash
# One-line install and update for xiegent-pi:
#   curl -fsSL https://raw.githubusercontent.com/inhyoe/xiegent-pi/main/scripts/get.sh | bash
# Run it again to update. Optional environment: XIEGENT_DIR (default ~/xiegent-pi), XIEGENT_SOURCE (git URL or local path),
# XIEGENT_REF (default main), XIEGENT_PRIVATE_REPO (cloned into ~/.xiegent/memory only when that folder is missing), PI.
# Everything lives in main(), called on the last line, so a download cut short never runs half a script.
main() {
	set -euo pipefail
	export GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=Never GH_PROMPT_DISABLED=1
	local dir="${XIEGENT_DIR:-$HOME/xiegent-pi}"
	local source="${XIEGENT_SOURCE:-https://github.com/inhyoe/xiegent-pi.git}"
	local ref="${XIEGENT_REF:-main}"

	local missing=0 node_version=""
	if ! command -v git >/dev/null 2>&1; then
		echo "오류: git이 없습니다. https://git-scm.com/downloads 에서 설치하세요." >&2; missing=1
	fi
	# get.sh also runs piped from a downloaded file, before package.json is present.
	# Keep this check in sync with the package and the locked Pi SDK.
	if ! command -v node >/dev/null 2>&1; then
		echo "오류: node가 없습니다. Node.js 22.19.0 이상을 https://nodejs.org 에서 설치하세요." >&2; missing=1
	elif ! node_version="$(node --version 2>/dev/null)" \
	  || ! [[ "${node_version%$'\r'}" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] \
	  || (( BASH_REMATCH[1] < 22 || (BASH_REMATCH[1] == 22 && BASH_REMATCH[2] < 19) )); then
		echo "오류: Node.js 22.19.0 이상이 필요합니다. node --version으로 현재 버전을 확인하세요." >&2; missing=1
	fi
	# Official pi is the default. Pi-Bolt only runs when PI=pi-bolt is given; it is never picked on its own.
	local pi="${PI:-}"
	if [ -z "$pi" ]; then
		if command -v pi >/dev/null 2>&1; then pi=pi
		else
			echo "오류: pi가 없습니다. 'npm install -g @earendil-works/pi-coding-agent'로 공식 pi를 설치하세요. Pi-Bolt를 쓰려면 PI=pi-bolt 를 붙여 다시 실행하세요." >&2; missing=1
		fi
	elif ! command -v "$pi" >/dev/null 2>&1; then
		echo "오류: PI=$pi 를 찾을 수 없습니다. 설치하거나 PI 값을 고치세요." >&2; missing=1
	fi
	[ "$missing" = 0 ] || exit 1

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
			echo "오류: $dir 가 이미 있고 git 저장소가 아닙니다. 지우거나 덮지 않았습니다. 옮기거나 XIEGENT_DIR로 다른 폴더를 지정하세요." >&2
			exit 1
		fi
		origin="$(git -C "$dir" remote get-url origin 2>/dev/null || true)"
		if [ -z "$origin" ] || ! same_remote; then
			echo "오류: $dir 는 다른 원격의 저장소입니다. 지우거나 덮지 않았습니다. XIEGENT_DIR로 다른 폴더를 지정하세요." >&2
			exit 1
		fi
		if ! changes="$(git -C "$dir" status --porcelain --untracked-files=normal --ignore-submodules=none </dev/null)"; then
			echo "오류: $dir 의 변경 상태를 확인하지 못해 중단합니다." >&2
			exit 1
		fi
		if [ -n "$changes" ]; then
			echo "오류: $dir 에 커밋하지 않은 변경이 있습니다. 커밋하거나 되돌린 뒤 다시 실행하세요. 아무것도 바꾸지 않았습니다." >&2
			exit 1
		fi
		echo "$dir 를 갱신합니다 ($ref)."
		if ! git -C "$dir" fetch --quiet -- origin "$ref" </dev/null; then
			echo "오류: $ref 를 내려받지 못했습니다. 네트워크와 XIEGENT_REF를 확인하세요." >&2
			exit 1
		fi
		if ! git -C "$dir" merge-base --is-ancestor HEAD FETCH_HEAD || ! git -C "$dir" merge --ff-only --no-overwrite-ignore --quiet FETCH_HEAD </dev/null; then
			echo "오류: $dir 에서 안전한 fast-forward가 되지 않습니다. 로컬 커밋이나 충돌 파일을 확인한 뒤 다시 실행하세요." >&2
			exit 1
		fi
	else
		echo "저장소($ref)를 $dir 에 받습니다."
		if ! git clone --quiet --branch "$ref" -- "$source" "$dir" </dev/null; then
			echo "오류: 저장소를 받지 못했습니다. 네트워크와 XIEGENT_SOURCE, XIEGENT_REF를 확인하세요." >&2
			exit 1
		fi
	fi

	if [ -n "${XIEGENT_PRIVATE_REPO:-}" ]; then
		local private
		private="$(node -p 'require("path").join(require("os").homedir(), ".xiegent", "memory").replace(/\\/g, "/")')"
		if [ -e "$private" ] || [ -L "$private" ]; then
			echo "개인 저장소: $private 가 이미 있어 그대로 둡니다."
		else
			echo "개인 저장소를 $private 에 받습니다."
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
				echo "오류: 개인 저장소를 받지 못했습니다. 접근 권한과 XIEGENT_PRIVATE_REPO 값을 확인하세요." >&2
				exit 1
			fi
		fi
	fi

	PI="$pi" bash "$dir/install.sh" </dev/null

	echo "설치가 끝났습니다. 다음 순서로 진행하세요."
	echo "1. $pi 를 열고 /login 으로 가진 구독에 로그인합니다."
	echo "2. $pi 를 다시 시작하거나 /reload 를 실행합니다."
	echo "3. /skill:xiegent-setup 으로 설치 상태를 진단합니다."
	echo "업데이트는 같은 설치 명령을 다시 실행하면 됩니다."
}

main "$@"
