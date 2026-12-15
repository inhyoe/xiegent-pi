#!/usr/bin/env bash
# Installs Xiegent into pi: links the shared config files and registers this repo as a pi package.
# Safe to re-run. An existing copy identical to the repo file is replaced by a link; a copy that differs is kept
# (it holds local settings) with a warning, unless XIEGENT_FORCE_LINK=1 moves it to <name>.bak.<timestamp> first.
set -euo pipefail
# Git Bash/MSYS `ln -s` silently copies files unless told to make native Windows symlinks.
# nativestrict fails instead of copying (needs Windows Developer Mode or an elevated shell).
case "$(uname -s)" in MINGW*|MSYS*) export MSYS=winsymlinks:nativestrict ;; CYGWIN*) export CYGWIN=winsymlinks:nativestrict ;; esac
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# A direct checkout and a piped bootstrap use the same choice and file rules.
source "$REPO/scripts/get.sh" --xiegent-install-functions
xg_requested_language
xg_check_node
xg_choose_language
export XIEGENT_LANGUAGE="$xg_language"
# The language is saved last, so a failed first install leaves no choice behind and the config links it already
# made read as an older Korean install on the next run. Say how to keep an English choice instead of losing it silently.
xg_language_saved=
xg_unsaved_language_hint() {
	local status=$?
	if [ "$status" -ne 0 ] && [ -z "$xg_language_saved" ] && [ "${xg_fingerprint:-}" = missing ] && [ "$xg_language" = en ]; then
		xg_say language-unsaved "note    the install did not finish, so English was not saved. Rerun with XIEGENT_LANGUAGE=en to keep English." "참고    설치가 끝나지 않아 영어 선택을 저장하지 못했습니다. XIEGENT_LANGUAGE=en 으로 다시 실행하면 영어를 유지합니다." >&2
	fi
}
trap xg_unsaved_language_hint EXIT
# pi finds its agent folder through Node's os.homedir() (USERPROFILE on Windows), which can differ from Git Bash's HOME.
if [ -n "${PI_CODING_AGENT_DIR:-}" ]; then
	AGENT="$PI_CODING_AGENT_DIR"
elif command -v node >/dev/null 2>&1; then
	AGENT="$(node -p 'require("path").join(require("os").homedir(), ".pi", "agent").replace(/\\/g, "/")')"
else
	AGENT="$HOME/.pi/agent"
fi
PI="${PI:-pi}"
mkdir -p "$AGENT"

link() {
	local src="$REPO/config/$1" dst="$AGENT/$1"
	if [ -L "$dst" ] && [ "$(readlink "$dst")" = "$src" ]; then xg_say link-ok "ok      $dst" "확인    $dst"; return; fi
	if [ -f "$dst" ] && [ ! -L "$dst" ]; then
		if cmp -s <(tr -d '\r' < "$src") <(tr -d '\r' < "$dst"); then
			rm "$dst"; xg_say link-replace "replace $dst (copy identical to repo)" "교체    $dst (저장소와 동일한 사본)"
		elif [ "${XIEGENT_FORCE_LINK:-0}" != 1 ]; then
			xg_say link-kept "WARNING $dst is a copy with local changes; kept. git pull will not update it. Compare with $src, or rerun with XIEGENT_FORCE_LINK=1 to back it up and link." "경고    $dst 에 개인 변경이 있어 그대로 둡니다. git pull로 갱신되지 않으니 $src 와 비교하거나 XIEGENT_FORCE_LINK=1로 다시 실행해 백업 후 연결하세요."
			return
		fi
	fi
	if [ -e "$dst" ] || [ -L "$dst" ]; then mv "$dst" "$dst.bak.$(date +%s)"; xg_say link-backup "backup  $dst" "백업    $dst"; fi
	if ! ln -s "$src" "$dst" || [ ! -L "$dst" ]; then
		xg_say link-error "ERROR   could not create a symlink at $dst. On Windows turn on Developer Mode (Settings > System > For developers) or run Git Bash as administrator, then rerun." "오류    $dst 에 심볼릭 링크를 만들 수 없습니다. Windows에서는 개발자 모드를 켜거나 관리자 권한으로 Git Bash에서 다시 실행하세요." >&2
		exit 1
	fi
	xg_say linked "linked  $dst -> $src" "연결    $dst -> $src"
}
link xiegent-task.json
link APPEND_SYSTEM.md
link xiegent-memory.json
link xiegent-clarify.json

if [ -e "$AGENT/models.json" ]; then
	xg_say models-kept "kept    $AGENT/models.json (compare with config/models.example.json)" "유지    $AGENT/models.json (config/models.example.json과 비교하세요)"
else
	cp "$REPO/config/models.example.json" "$AGENT/models.json"; chmod 600 "$AGENT/models.json"
	xg_say models-created "created $AGENT/models.json from config/models.example.json" "생성    $AGENT/models.json (config/models.example.json 기준)"
fi

shopt -s nullglob
for src in "$REPO/extensions"/*/; do
	name="$(basename "$src")"
	[ "$name" = "shared" ] && continue
	if [ -e "$AGENT/extensions/$name" ]; then xg_say extension-duplicate "WARNING $AGENT/extensions/$name also exists; remove it or the tools load twice" "경고    $AGENT/extensions/$name 도 있어 도구가 두 번 로드될 수 있습니다. 중복 설치를 확인하세요."; fi
done
for src in "$REPO/skills"/*/; do
	name="$(basename "$src")"
	if [ -e "$AGENT/skills/$name" ]; then xg_say skill-duplicate "WARNING $AGENT/skills/$name also exists; remove it" "경고    $AGENT/skills/$name 도 있습니다. 중복 설치를 확인하세요."; fi
	if [ -e "$HOME/.agents/skills/$name" ]; then xg_say fallback-duplicate "WARNING $HOME/.agents/skills/$name also exists; pi keeps that copy and skips this package's (an identical copy is excluded automatically at session start)" "경고    $HOME/.agents/skills/$name 도 있습니다. pi는 해당 사본을 우선합니다. 동일 사본은 세션 시작 시 자동 제외합니다."; fi
done
shopt -u nullglob

if command -v node >/dev/null 2>&1; then
	node --experimental-strip-types "$REPO/scripts/portable-env-apply.mjs"
else
	xg_say missing-overlay "note    node not found; the private overlay is applied on the next session start." "참고    node가 없어 개인 설정은 다음 세션 시작 시 적용합니다."
fi

if command -v node >/dev/null 2>&1; then
	node --experimental-strip-types "$REPO/scripts/public-defaults-apply.mjs"
else
	xg_say missing-defaults "note    node not found; skipped public defaults." "참고    node가 없어 기본 설정 적용을 건너뜁니다."
fi

"$PI" install "$REPO"

node_path() {
	if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s\n' "$1"; fi
}

PKG_MANIFEST_HOST="$(node_path "$REPO/config/packages.json")"
SETTINGS_HOST="$(node_path "$AGENT/settings.json")"

if [ -f "$REPO/config/packages.json" ] && command -v node >/dev/null 2>&1; then
	PI_RAW_VER="$("$PI" --version 2>/dev/null || true)"
	node - "$PKG_MANIFEST_HOST" "$PI_RAW_VER" <<'NODE'
const fs = require("node:fs");
const manifest = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const rawVer = process.argv[3] || "";
const parseSemver = (s) => {
	const m = /^\s*v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?/.exec(String(s || ""));
	if (!m) return null;
	return { major: Number(m[1]), minor: Number(m[2]), patch: m[3] !== undefined ? Number(m[3]) : 0, pre: m[4] ? m[4].split(".") : [], raw: `${Number(m[1])}.${Number(m[2])}.${m[3] !== undefined ? Number(m[3]) : 0}${m[4] ? `-${m[4]}` : ""}` };
};
const cmp = (a, b) => {
	if (a.major !== b.major) return a.major - b.major;
	if (a.minor !== b.minor) return a.minor - b.minor;
	if (a.patch !== b.patch) return a.patch - b.patch;
	if (a.pre.length === 0 && b.pre.length === 0) return 0;
	if (a.pre.length === 0) return 1;
	if (b.pre.length === 0) return -1;
	const n = Math.max(a.pre.length, b.pre.length);
	for (let i = 0; i < n; i++) {
		const x = a.pre[i], y = b.pre[i];
		if (x === undefined) return -1;
		if (y === undefined) return 1;
		const nx = /^\d+$/.test(x) ? Number(x) : null;
		const ny = /^\d+$/.test(y) ? Number(y) : null;
		if (nx !== null && ny !== null) { if (nx !== ny) return nx - ny; }
		else if (nx !== null) return -1;
		else if (ny !== null) return 1;
		else if (x !== y) return x < y ? -1 : 1;
	}
	return 0;
};
const min = parseSemver(manifest.minPiVersion);
const cur = parseSemver(rawVer);
if (min && !cur) {
	console.log(process.env.XIEGENT_LANGUAGE === "ko" ? `경고    pi 버전을 확인하지 못했습니다(최소 ${min.raw}). pi --version으로 확인하세요.` : `WARNING could not check pi version (minPiVersion: ${min.raw}); run 'pi --version' to verify.`);
} else if (min && cur && cmp(cur, min) < 0) {
	console.log(process.env.XIEGENT_LANGUAGE === "ko" ? `경고    pi 버전 ${cur.raw}이 최소 버전 ${min.raw}보다 낮습니다. pi update --self를 실행하세요.` : `WARNING pi version ${cur.raw} is older than minPiVersion ${min.raw}; run 'pi update --self'.`);
} else if (min && cur) {
	console.log(process.env.XIEGENT_LANGUAGE === "ko" ? `확인    pi 버전 ${cur.raw} (>= ${min.raw})` : `ok      pi version ${cur.raw} (>= ${min.raw})`);
}
NODE

	STANDARD_SPECS="$(node - "$PKG_MANIFEST_HOST" <<'NODE'
const fs = require("node:fs");
const NPM_RE = /^npm:(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9][A-Za-z0-9._+-]*)?$/;
const GIT_RE = /^git:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d+)?(?:\/[A-Za-z0-9._-]+){2,}(?:\.git)?(?:@[A-Za-z0-9][A-Za-z0-9._/-]*)?$/;
const isValid = (s) => typeof s === "string" && s.length > 0 && !s.startsWith("-") && !/[\x00-\x1f\x7f\s\\]/.test(s) && !s.split("/").some((p) => p === "." || p === "..") && (NPM_RE.test(s) || GIT_RE.test(s));
const manifest = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
for (const entry of manifest.packages || []) {
	const src = typeof entry === "string" ? entry : (entry && typeof entry === "object" && typeof entry.source === "string" ? entry.source : null);
	if (!src || !isValid(src)) {
		console.error(process.env.XIEGENT_LANGUAGE === "ko" ? `경고    config/packages.json의 잘못된 패키지 항목을 건너뜁니다: ${String(src ?? entry)}` : `WARNING skipping invalid package spec in config/packages.json: ${String(src ?? entry)}`);
		continue;
	}
	console.log(src);
}
NODE
)"

	while IFS= read -r spec; do
		[ -n "$spec" ] || continue
		"$PI" install "$spec"
	done <<< "$STANDARD_SPECS"

	node - "$PKG_MANIFEST_HOST" "$SETTINGS_HOST" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const FILTER_KEYS = ["extensions", "skills", "prompts", "themes"];
const NPM_RE = /^npm:(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9][A-Za-z0-9._+-]*)?$/;
const GIT_RE = /^git:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d+)?(?:\/[A-Za-z0-9._-]+){2,}(?:\.git)?(?:@[A-Za-z0-9][A-Za-z0-9._/-]*)?$/;
const isValid = (s) => typeof s === "string" && s.length > 0 && !s.startsWith("-") && !/[\x00-\x1f\x7f\s\\]/.test(s) && !s.split("/").some((p) => p === "." || p === "..") && (NPM_RE.test(s) || GIT_RE.test(s));
const parseIdentity = (s) => {
	if (typeof s !== "string") return null;
	if (s.startsWith("npm:")) {
		const r = s.slice(4), slash = r.indexOf("/"), at = r.lastIndexOf("@");
		const hasVer = at > (slash >= 0 ? slash + 1 : 0);
		return { id: `npm:${hasVer ? r.slice(0, at) : r}`, ref: hasVer ? r.slice(at + 1) : undefined };
	}
	if (s.startsWith("git:")) {
		const r = s.slice(4).replace(/^https?:\/\//i, ""), at = r.lastIndexOf("@");
		const hasRef = at > r.indexOf("/");
		const repo = (hasRef ? r.slice(0, at) : r).replace(/\.git$/i, "").replace(/\/+$/, "");
		const slash = repo.indexOf("/");
		return { id: `git:${(slash >= 0 ? repo.slice(0, slash) : repo).toLowerCase()}${slash >= 0 ? repo.slice(slash) : ""}`, ref: hasRef ? r.slice(at + 1) : undefined };
	}
	return null;
};
const parseId = (s) => parseIdentity(s)?.id ?? null;
const arrEq = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);

const manifest = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const settingsPath = process.argv[3];
const optionEntries = [];
for (const entry of manifest.packages || []) {
	if (!entry || typeof entry !== "object" || Array.isArray(entry) || !isValid(entry.source)) continue;
	const opts = {};
	let any = false;
	for (const k of FILTER_KEYS) {
		if (Array.isArray(entry[k]) && entry[k].every((v) => typeof v === "string" && !/[\x00-\x1f\x7f]/.test(v))) {
			opts[k] = entry[k];
			any = true;
		}
	}
	const idInfo = parseIdentity(entry.source);
	if (any && idInfo) optionEntries.push({ id: idInfo.id, ref: idInfo.ref, source: entry.source, opts });
}
if (optionEntries.length === 0) process.exit(0);

let settings = {};
const existed = fs.existsSync(settingsPath);
if (existed) {
	try {
		settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
	} catch (e) {
		console.error(process.env.XIEGENT_LANGUAGE === "ko" ? `경고    settings.json이 올바른 JSON이 아니어서 옵션 조정을 건너뜁니다.` : `WARNING skipping settings.json option alignment (invalid JSON): ${e.message}`);
		process.exit(0);
	}
	if (!settings || typeof settings !== "object" || Array.isArray(settings) || (settings.packages !== undefined && !Array.isArray(settings.packages))) {
		console.error(process.env.XIEGENT_LANGUAGE === "ko" ? `경고    settings.json의 packages가 배열이 아니어서 옵션 조정을 건너뜁니다.` : "WARNING skipping settings.json option alignment (packages is not an array)");
		process.exit(0);
	}
}

const byId = new Map(optionEntries.map((o) => [o.id, o]));
const packages = Array.isArray(settings.packages) ? [...settings.packages] : [];
const seen = new Set();
let changed = false;

for (let i = 0; i < packages.length; i++) {
	const cur = packages[i];
	const src = typeof cur === "string" ? cur : (cur && typeof cur === "object" && typeof cur.source === "string" ? cur.source : null);
	const id = parseId(src);
	if (!id) continue;
	seen.add(id);
	const exp = byId.get(id);
	if (!exp) continue;
	const curObj = cur && typeof cur === "object" && !Array.isArray(cur) ? cur : null;
	const targetSource = exp.ref !== undefined ? exp.source : src;
	const ok = curObj && curObj.source === targetSource && Object.entries(exp.opts).every(([k, arr]) => arrEq(curObj[k], arr));
	if (!ok) {
		packages[i] = { ...(curObj || {}), source: targetSource, ...exp.opts };
		changed = true;
	}
}
for (const exp of optionEntries) {
	if (!seen.has(exp.id)) {
		packages.push({ source: exp.source, ...exp.opts });
		changed = true;
	}
}

if (changed) {
	const dir = path.dirname(settingsPath);
	fs.mkdirSync(dir, { recursive: true });
	if (existed) {
		let bak = `${settingsPath}.bak.${Math.floor(Date.now() / 1000)}`;
		if (fs.existsSync(bak)) {
			let n = 1;
			while (fs.existsSync(`${bak}.${n}`)) n += 1;
			bak = `${bak}.${n}`;
		}
		fs.copyFileSync(settingsPath, bak);
		console.log(process.env.XIEGENT_LANGUAGE === "ko" ? `백업    ${bak}` : `backup  ${bak}`);
	}
	const tmp = path.join(dir, `.settings.json.tmp.${process.pid}.${Date.now()}`);
	fs.writeFileSync(tmp, `${JSON.stringify({ ...settings, packages }, null, 2)}\n`, "utf8");
	fs.renameSync(tmp, settingsPath);
	console.log(process.env.XIEGENT_LANGUAGE === "ko" ? `조정    ${settingsPath} (패키지 옵션)` : `aligned ${settingsPath} (package options)`);
}
NODE
fi

# Commit language only after the repo, companions and their settings all succeeded.
# The runtime store owns private writes, unknown-key preservation and the final recheck.
if ! node --experimental-strip-types --input-type=module - "$(node_path "$REPO/extensions/shared/ui-language.ts")" "$(node_path "$AGENT")" "$xg_fingerprint" <<'NODE'
import { pathToFileURL } from "node:url";
const [modulePath, agentDir, fingerprint] = process.argv.slice(2);
try {
	const { saveUiLanguage } = await import(pathToFileURL(modulePath).href);
	saveUiLanguage(agentDir, process.env.XIEGENT_LANGUAGE, fingerprint);
} catch { process.exitCode = 1; }
NODE
then
	xg_say ui-save-error "Error: could not save xiegent-ui.json. Check for a concurrent edit or a pending write and retry." "오류: xiegent-ui.json을 저장하지 못했습니다. 다른 변경이나 미완료 쓰기를 확인한 후 다시 실행하세요." >&2
	exit 1
fi
xg_language_saved=1
xg_say done "done. Log in to the providers in pi with /login, then run /reload." "설치가 끝났습니다. pi에서 /login 으로 로그인한 뒤 /reload 를 실행하세요."
