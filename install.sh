#!/usr/bin/env bash
# Installs Xiegent into pi: links the shared config files and registers this repo as a pi package.
# Safe to re-run. An existing copy identical to the repo file is replaced by a link; a copy that differs is kept
# (it holds local settings) with a warning, unless XIEGENT_FORCE_LINK=1 moves it to <name>.bak.<timestamp> first.
set -euo pipefail
# Git Bash/MSYS `ln -s` silently copies files unless told to make native Windows symlinks.
# nativestrict fails instead of copying (needs Windows Developer Mode or an elevated shell).
case "$(uname -s)" in MINGW*|MSYS*) export MSYS=winsymlinks:nativestrict ;; CYGWIN*) export CYGWIN=winsymlinks:nativestrict ;; esac
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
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
	if [ -L "$dst" ] && [ "$(readlink "$dst")" = "$src" ]; then echo "ok      $dst"; return; fi
	if [ -f "$dst" ] && [ ! -L "$dst" ]; then
		if cmp -s <(tr -d '\r' < "$src") <(tr -d '\r' < "$dst"); then
			rm "$dst"; echo "replace $dst (copy identical to repo)"
		elif [ "${XIEGENT_FORCE_LINK:-0}" != 1 ]; then
			echo "WARNING $dst is a copy with local changes; kept. git pull will not update it. Compare with $src, or rerun with XIEGENT_FORCE_LINK=1 to back it up and link."
			return
		fi
	fi
	if [ -e "$dst" ] || [ -L "$dst" ]; then mv "$dst" "$dst.bak.$(date +%s)"; echo "backup  $dst"; fi
	if ! ln -s "$src" "$dst" || [ ! -L "$dst" ]; then
		echo "ERROR   could not create a symlink at $dst. On Windows turn on Developer Mode (Settings > System > For developers) or run Git Bash as administrator, then rerun." >&2
		exit 1
	fi
	echo "linked  $dst -> $src"
}
link xiegent-task.json
link APPEND_SYSTEM.md
link xiegent-memory.json
link xiegent-clarify.json

if [ -e "$AGENT/models.json" ]; then
	echo "kept    $AGENT/models.json (compare with config/models.example.json)"
else
	cp "$REPO/config/models.example.json" "$AGENT/models.json"; chmod 600 "$AGENT/models.json"
	echo "created $AGENT/models.json from config/models.example.json"
fi

shopt -s nullglob
for src in "$REPO/extensions"/*/; do
	name="$(basename "$src")"
	[ "$name" = "shared" ] && continue
	if [ -e "$AGENT/extensions/$name" ]; then echo "WARNING $AGENT/extensions/$name also exists; remove it or the tools load twice"; fi
done
for src in "$REPO/skills"/*/; do
	name="$(basename "$src")"
	if [ -e "$AGENT/skills/$name" ]; then echo "WARNING $AGENT/skills/$name also exists; remove it"; fi
	if [ -e "$HOME/.agents/skills/$name" ]; then echo "WARNING $HOME/.agents/skills/$name also exists; pi keeps that copy and skips this package's (an identical copy is excluded automatically at session start)"; fi
done
shopt -u nullglob

if command -v node >/dev/null 2>&1; then
	node "$REPO/scripts/portable-env-apply.mjs"
else
	echo "note    node not found; the private overlay is applied on the next session start."
fi

if command -v node >/dev/null 2>&1; then
	node "$REPO/scripts/public-defaults-apply.mjs"
else
	echo "note    node not found; skipped public defaults."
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
	console.log(`WARNING could not check pi version (minPiVersion: ${min.raw}); run 'pi --version' to verify.`);
} else if (min && cur && cmp(cur, min) < 0) {
	console.log(`WARNING pi version ${cur.raw} is older than minPiVersion ${min.raw}; run 'pi update --self'.`);
} else if (min && cur) {
	console.log(`ok      pi version ${cur.raw} (>= ${min.raw})`);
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
		console.error(`WARNING skipping invalid package spec in config/packages.json: ${String(src ?? entry)}`);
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
		console.error(`WARNING skipping settings.json option alignment (invalid JSON): ${e.message}`);
		process.exit(0);
	}
	if (!settings || typeof settings !== "object" || Array.isArray(settings) || (settings.packages !== undefined && !Array.isArray(settings.packages))) {
		console.error("WARNING skipping settings.json option alignment (packages is not an array)");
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
		console.log(`backup  ${bak}`);
	}
	const tmp = path.join(dir, `.settings.json.tmp.${process.pid}.${Date.now()}`);
	fs.writeFileSync(tmp, `${JSON.stringify({ ...settings, packages }, null, 2)}\n`, "utf8");
	fs.renameSync(tmp, settingsPath);
	console.log(`aligned ${settingsPath} (package options)`);
}
NODE
fi

echo "done. Log in to the providers in pi with /login, then run /reload."
