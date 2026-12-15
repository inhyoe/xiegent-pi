// xiegent 설치 상태 검사 스크립트 (의존성 없음, node 내장만).
// 사용법: node skills/xiegent-setup/check.mjs [--json]
// 설계: docs/specs/2026-10-27-setup-tidy-clarify-design.md 1절
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_DIR = path.resolve(HERE, "..", "..");

const LINKED_FILES = [
  "xiegent-task.json",
  "APPEND_SYSTEM.md",
  "xiegent-memory.json",
  "xiegent-clarify.json",
];
const LINKED_JSON_FILES = [
  "xiegent-task.json",
  "xiegent-memory.json",
  "xiegent-clarify.json",
];

const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 19;
const MIN_NODE_VERSION = String(MIN_NODE_MAJOR) + "." + MIN_NODE_MINOR + ".0";
const RESOURCE_FILTER_KEYS = ["extensions", "skills", "prompts", "themes"];
const NPM_SPEC_RE =
  /^npm:(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9][A-Za-z0-9._+-]*)?$/;
const GIT_SPEC_RE =
  /^git:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d+)?(?:\/[A-Za-z0-9._-]+){2,}(?:\.git)?(?:@[A-Za-z0-9][A-Za-z0-9._/-]*)?$/;

function hasControlChar(s) {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasControlOrTraversal(s) {
  return (
    typeof s !== "string" ||
    s.length === 0 ||
    s.startsWith("-") ||
    hasControlChar(s) ||
    /[\s\\]/.test(s) ||
    s.split("/").some((seg) => seg === "." || seg === "..")
  );
}

function isValidPackageSpec(spec) {
  if (hasControlOrTraversal(spec)) return false;
  return NPM_SPEC_RE.test(spec) || GIT_SPEC_RE.test(spec);
}

function parsePackageIdentity(source) {
  if (typeof source !== "string") return null;
  const s = source.trim();
  if (s.startsWith("npm:")) {
    const rest = s.slice(4);
    if (!rest) return null;
    const slash = rest.indexOf("/");
    const at = rest.lastIndexOf("@");
    const hasVer = at > (slash >= 0 ? slash + 1 : 0);
    const name = hasVer ? rest.slice(0, at) : rest;
    const ref = hasVer ? rest.slice(at + 1) : undefined;
    return { kind: "npm", id: `npm:${name}`, ref, label: name };
  }
  if (s.startsWith("git:")) {
    const rest = s.slice(4).replace(/^https?:\/\//i, "");
    if (!rest) return null;
    const at = rest.lastIndexOf("@");
    const hasRef = at > rest.indexOf("/");
    const repoRaw = (hasRef ? rest.slice(0, at) : rest).replace(/\.git$/i, "").replace(/\/+$/, "");
    const ref = hasRef ? rest.slice(at + 1) : undefined;
    const slash = repoRaw.indexOf("/");
    const host = slash >= 0 ? repoRaw.slice(0, slash).toLowerCase() : repoRaw.toLowerCase();
    const repoPath = slash >= 0 ? repoRaw.slice(slash) : "";
    return { kind: "git", id: `git:${host}${repoPath}`, ref, label: repoRaw.split("/").pop() ?? repoRaw };
  }
  return null;
}

function parseSemver(raw) {
  const m = /^\s*v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?/.exec(String(raw ?? ""));
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = m[3] !== undefined ? Number(m[3]) : 0;
  const pre = m[4] ? m[4].split(".") : [];
  const rawVer = `${major}.${minor}.${patch}${m[4] ? `-${m[4]}` : ""}`;
  return { major, minor, patch, pre, raw: rawVer };
}

function compareSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.pre.length === 0 && b.pre.length === 0) return 0;
  if (a.pre.length === 0) return 1;
  if (b.pre.length === 0) return -1;
  const len = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < len; i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x) ? Number(x) : null;
    const ny = /^\d+$/.test(y) ? Number(y) : null;
    if (nx !== null && ny !== null) {
      if (nx !== ny) return nx - ny;
    } else if (nx !== null) {
      return -1;
    } else if (ny !== null) {
      return 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

function unwrapWindowsCmdJs(binPath) {
  if (process.platform !== "win32" || !/\.(cmd|bat)$/i.test(binPath)) return null;
  const dir = path.dirname(binPath);
  const scopeRoot = path.basename(dir).toLowerCase() === ".bin" ? path.dirname(dir) : dir;
  try {
    const body = fs.readFileSync(binPath, "utf8").slice(0, 2048);
    const m = /"%(?:~dp0|dp0%)[\\/]?([^"%\r\n]+\.js)"/i.exec(body);
    if (m) {
      const candidate = path.resolve(dir, m[1]);
      const rel = path.relative(scopeRoot, candidate);
      if (!rel.startsWith("..") && !path.isAbsolute(rel) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
  } catch {
    // 해석 불가
  }
  if (path.basename(binPath).toLowerCase() === "pi.cmd") {
    const launcher = path.join(dir, "pi-launcher.js");
    try {
      if (fs.statSync(launcher).isFile()) return launcher;
    } catch {
      // 없음
    }
  }
  return null;
}

function stringArraysEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

function defaultWhich(cmd, env) {
  if (cmd.includes("/") || cmd.includes("\\")) {
    try {
      fs.accessSync(cmd, fs.constants.X_OK);
      if (fs.statSync(cmd).isFile()) return cmd;
    } catch {
      return null;
    }
    return null;
  }
  const pathEnv = String(env.PATH ?? env.Path ?? "").split(path.delimiter);
  const pathext = String(env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean);
  const exts =
    process.platform === "win32"
      ? path.extname(cmd)
        ? ["", ...pathext]
        : pathext
      : [""];
  for (const dir of pathEnv) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = path.join(dir, cmd + ext.toLowerCase());
      try {
        fs.accessSync(full, fs.constants.X_OK);
        if (fs.statSync(full).isFile()) return full;
      } catch {
        // 다음 후보 계속
      }
    }
  }
  return null;
}

function parseNodeVersion(v) {
  const m = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.exec(String(v ?? "").trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]) };
}

function resolveOpts(opts = {}) {
  const env = opts.env ?? process.env;
  const home = env.HOME ?? os.homedir();
  return {
    env,
    agentDir:
      opts.agentDir ?? env.PI_CODING_AGENT_DIR ?? path.join(home, ".pi/agent"),
    repoDir: opts.repoDir ?? DEFAULT_REPO_DIR,
    home,
    which: opts.which ?? ((cmd) => defaultWhich(cmd, env)),
    nodeVersion: opts.nodeVersion ?? process.version,
    piVersion: opts.piVersion,
    execFile: opts.execFile,
  };
}

function checkNodeVersion(o) {
  const raw = o.nodeVersion;
  const parsed = parseNodeVersion(raw);
  if (!parsed) {
    return {
      id: "node-version",
      status: "fail",
      label: "Node 버전",
      detail: `버전을 알 수 없음: ${raw}`,
      fix: `Node ${MIN_NODE_VERSION} 이상을 설치하세요 (package.json engines 참조)`,
    };
  }
  const ok =
    parsed.major > MIN_NODE_MAJOR ||
    (parsed.major === MIN_NODE_MAJOR && parsed.minor >= MIN_NODE_MINOR);
  if (ok) {
    return {
      id: "node-version",
      status: "pass",
      label: "Node 버전",
      detail: `${raw} (>= ${MIN_NODE_VERSION} 요구 충족)`,
    };
  }
  return {
    id: "node-version",
    status: "fail",
    label: "Node 버전",
    detail: `${raw} (>= ${MIN_NODE_VERSION} 필요)`,
    fix: `Node ${MIN_NODE_VERSION} 이상으로 업그레이드하세요`,
  };
}

function findPiBinary(o) {
  const fromEnv = o.env.PI ? [o.env.PI] : [];
  const candidates = [...new Set([...fromEnv, "pi", "pi-bolt"])];
  for (const cmd of candidates) {
    let found = null;
    try {
      found = o.which(cmd);
    } catch {
      found = null;
    }
    if (found) return { cmd, found };
  }
  return { cmd: null, found: null, candidates };
}

function checkPiBinary(o) {
  const res = findPiBinary(o);
  if (res.found) {
    return {
      id: "pi-binary",
      status: "pass",
      label: "pi 실행 파일",
      detail: `${res.cmd} 발견: ${res.found}`,
    };
  }
  return {
    id: "pi-binary",
    status: "fail",
    label: "pi 실행 파일",
    detail: `${res.candidates.join(", ")} 모두 없음`,
    fix: "pi를 먼저 설치하세요. Pi-Bolt 사용자는 PI=pi-bolt 로 실행하세요",
  };
}

function readPackagesManifest(o) {
  const file = path.join(o.repoDir, "config", "packages.json");
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    return { ok: false, error: `${file} 읽기 실패 (${e.message})` };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return { ok: false, error: `config/packages.json 파싱 실패 (${e.message})` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "config/packages.json 형식이 객체가 아님" };
  }
  return { ok: true, manifest: parsed };
}

function checkPiVersion(o) {
  const loaded = readPackagesManifest(o);
  if (!loaded.ok) {
    return {
      id: "pi-version",
      status: "warn",
      label: "pi 버전",
      detail: loaded.error,
      fix: "저장소의 config/packages.json을 확인하세요",
    };
  }
  const minRaw = loaded.manifest.minPiVersion;
  const minParsed = typeof minRaw === "string" ? parseSemver(minRaw) : null;
  if (!minParsed) {
    return {
      id: "pi-version",
      status: "warn",
      label: "pi 버전",
      detail: `config/packages.json의 minPiVersion이 유효하지 않음: ${String(minRaw)}`,
      fix: "config/packages.json의 minPiVersion을 확인하세요",
    };
  }

  let rawVersion;
  if (o.piVersion !== undefined) {
    rawVersion = String(o.piVersion);
  } else {
    const bin = findPiBinary(o);
    if (!bin.found) {
      return {
        id: "pi-version",
        status: "warn",
        label: "pi 버전",
        detail: "pi 실행 파일이 없어 버전을 확인할 수 없음",
        fix: "pi를 먼저 설치하세요",
      };
    }
    try {
      const execOpts = { encoding: "utf8", timeout: 5000, shell: false };
      if (o.execFile) {
        const out = o.execFile(bin.found, ["--version"], execOpts);
        rawVersion = typeof out === "string" ? out : String(out?.stdout ?? "");
      } else {
        const jsEntry = unwrapWindowsCmdJs(bin.found);
        rawVersion = jsEntry
          ? execFileSync(process.execPath, [jsEntry, "--version"], { ...execOpts, windowsHide: true })
          : execFileSync(bin.found, ["--version"], { ...execOpts, windowsHide: true });
      }
    } catch (e) {
      return {
        id: "pi-version",
        status: "warn",
        label: "pi 버전",
        detail: `pi --version 실행 실패 (${e?.message ?? e})`,
        fix: "pi --version 실행 상태를 확인하세요",
      };
    }
  }

  const parsed = parseSemver(rawVersion);
  if (!parsed) {
    return {
      id: "pi-version",
      status: "warn",
      label: "pi 버전",
      detail: `pi 버전을 해석할 수 없음: ${rawVersion.trim() || "(빈 출력)"}`,
      fix: "pi --version 출력을 확인하세요",
    };
  }
  if (compareSemver(parsed, minParsed) >= 0) {
    return {
      id: "pi-version",
      status: "pass",
      label: "pi 버전",
      detail: `${parsed.raw} (>= ${minParsed.raw} 요구 충족)`,
    };
  }
  return {
    id: "pi-version",
    status: "warn",
    label: "pi 버전",
    detail: `${parsed.raw} (< 최소 요구 ${minParsed.raw})`,
    fix: `pi update --self 로 pi를 ${minParsed.raw} 이상으로 업데이트하세요`,
  };
}

function checkGitGh(o) {
  let git = null;
  let gh = null;
  try {
    git = o.which("git");
  } catch {
    git = null;
  }
  try {
    gh = o.which("gh");
  } catch {
    gh = null;
  }
  if (!git) {
    return {
      id: "git-gh",
      status: "fail",
      label: "git / gh",
      detail: "git 없음",
      fix: "git을 설치하세요 (gh는 clone 안내에만 쓰이므로 없어도 됨)",
    };
  }
  if (!gh) {
    return {
      id: "git-gh",
      status: "warn",
      label: "git / gh",
      detail: `git 발견: ${git}, gh 없음 (clone 안내에만 필요)`,
    };
  }
  return {
    id: "git-gh",
    status: "pass",
    label: "git / gh",
    detail: `git: ${git}, gh: ${gh}`,
  };
}

function checkConfigSymlinks(o) {
  const problems = [];
  for (const name of LINKED_FILES) {
    const linkPath = path.join(o.agentDir, name);
    const expected = path.join(o.repoDir, "config", name);
    let stat = null;
    try {
      stat = fs.lstatSync(linkPath);
    } catch {
      problems.push(`${name}: 링크 없음`);
      continue;
    }
    if (!stat.isSymbolicLink()) {
      problems.push(`${name}: 심볼릭 링크가 아님`);
      continue;
    }
    let target;
    try {
      target = fs.readlinkSync(linkPath);
    } catch {
      problems.push(`${name}: 링크 대상 읽기 실패`);
      continue;
    }
    const resolved = path.normalize(
      path.resolve(path.dirname(linkPath), target),
    );
    if (resolved !== path.normalize(expected)) {
      problems.push(`${name}: 다른 곳을 가리킴 (${target})`);
    }
  }
  if (problems.length === 0) {
    return {
      id: "config-symlinks",
      status: "pass",
      label: "설정 심볼릭 링크",
      detail: `4개 링크가 config/를 가리킴 (${LINKED_FILES.join(", ")})`,
    };
  }
  return {
    id: "config-symlinks",
    status: "fail",
    label: "설정 심볼릭 링크",
    detail: problems.join("; "),
    fix: `install.sh를 다시 실행하세요: bash "${path.join(o.repoDir, "install.sh")}"`,
  };
}

function checkModelsJson(o) {
  const file = path.join(o.agentDir, "models.json");
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return {
      id: "models-json",
      status: "fail",
      label: "models.json",
      detail: `${file} 없음`,
      fix: `install.sh를 다시 실행하세요: bash "${path.join(o.repoDir, "install.sh")}"`,
    };
  }
  try {
    JSON.parse(raw);
  } catch (e) {
    return {
      id: "models-json",
      status: "fail",
      label: "models.json",
      detail: `JSON 파싱 실패: ${e.message}`,
      fix: "models.json을 고치거나 config/models.example.json과 비교하세요",
    };
  }
  try {
    const mode = fs.statSync(file).mode & 0o777;
    if (mode !== 0o600) {
      return {
        id: "models-json",
        status: "warn",
        label: "models.json",
        detail: `파싱 가능하나 권한이 ${mode.toString(8)} (600 권장)`,
        fix: `chmod 600 "${file}"`,
      };
    }
  } catch {
    return {
      id: "models-json",
      status: "warn",
      label: "models.json",
      detail: "파싱 가능하나 권한 확인 실패",
    };
  }
  return {
    id: "models-json",
    status: "pass",
    label: "models.json",
    detail: "존재 + 파싱 가능 + 권한 600",
  };
}

function checkLinkedConfigJson(o) {
  const problems = [];
  for (const name of LINKED_JSON_FILES) {
    const file = path.join(o.agentDir, name);
    try {
      JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      problems.push(`${name}: 읽기·파싱 실패 (${e.message})`);
    }
  }
  if (problems.length === 0) {
    return {
      id: "linked-config-json",
      status: "pass",
      label: "링크된 설정 JSON",
      detail: `${LINKED_JSON_FILES.join(", ")} 파싱 가능`,
    };
  }
  return {
    id: "linked-config-json",
    status: "fail",
    label: "링크된 설정 JSON",
    detail: problems.join("; "),
    fix: `install.sh를 다시 실행하세요: bash "${path.join(o.repoDir, "install.sh")}"`,
  };
}

function listNames(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() || e.isSymbolicLink())
      .map((e) => e.name);
  } catch {
    return null;
  }
}

function checkDuplicateCopies(o) {
  const dups = [];
  const pairs = [
    ["extensions", path.join(o.repoDir, "extensions")],
    ["skills", path.join(o.repoDir, "skills")],
  ];
  for (const [sub, repoSub] of pairs) {
    const repoNames = listNames(repoSub);
    if (repoNames === null) continue;
    const idx = repoNames.indexOf("shared");
    if (idx >= 0) repoNames.splice(idx, 1);
    for (const name of repoNames) {
      let exists = false;
      try {
        fs.lstatSync(path.join(o.agentDir, sub, name));
        exists = true;
      } catch {
        exists = false;
      }
      if (exists) dups.push(`${sub}/${name}`);
    }
  }
  if (dups.length === 0) {
    return {
      id: "duplicate-copy",
      status: "pass",
      label: "중복 사본",
      detail: "agentDir에 같은 이름의 사본 없음",
    };
  }
  return {
    id: "duplicate-copy",
    status: "warn",
    label: "중복 사본",
    detail: `도구가 두 번 로드됨: ${dups.join(", ")}`,
    fix: `${o.agentDir}/extensions/ 및 skills/ 아래 같은 이름의 사본을 지우세요 (install.sh 경고와 동일 기준)`,
  };
}

function checkPackageRegistered(o) {
  const file = path.join(o.agentDir, "settings.json");
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return {
      id: "package-registered",
      status: "warn",
      label: "pi 패키지 등록",
      detail: `${file} 없음`,
      fix: "pi에서 패키지 목록을 확인하세요",
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return {
      id: "package-registered",
      status: "warn",
      label: "pi 패키지 등록",
      detail: `settings.json 파싱 실패 (${e.message})`,
      fix: "pi에서 패키지 목록을 확인하세요",
    };
  }
  const packages = parsed?.packages;
  if (!Array.isArray(packages)) {
    return {
      id: "package-registered",
      status: "warn",
      label: "pi 패키지 등록",
      detail: "settings.json에서 packages 형식을 찾지 못함",
      fix: "pi에서 패키지 목록을 확인하세요",
    };
  }
  const want = path.normalize(o.repoDir);
  let wantReal = null;
  try {
    wantReal = fs.realpathSync(want);
  } catch {
    wantReal = null;
  }
  const samePath = (a, b) => path.normalize(a) === path.normalize(b);
  const found = packages.some((p) => {
    if (typeof p === "string") {
      const abs = path.isAbsolute(p)
        ? path.normalize(p)
        : path.normalize(path.resolve(o.agentDir, p));
      if (samePath(abs, want)) return true;
      try {
        const real = fs.realpathSync(abs);
        if (wantReal && samePath(real, wantReal)) return true;
      } catch {
        // 존재하지 않는 경로면 무시
      }
      return false;
    }
    const s = JSON.stringify(p);
    return s.includes(want) || want.includes(path.normalize(String(s)));
  });
  if (found) {
    return {
      id: "package-registered",
      status: "pass",
      label: "pi 패키지 등록",
      detail: `packages에서 저장소 경로 확인: ${want}`,
    };
  }
  return {
    id: "package-registered",
    status: "warn",
    label: "pi 패키지 등록",
    detail: `packages에서 저장소 경로(${want})를 찾지 못함`,
    fix: "pi에서 패키지 목록을 확인하세요",
  };
}

function checkCompanionPackages(o) {
  const fixText = `pi에서 /xiegent-sync 를 실행하거나 bash "${path.join(o.repoDir, "install.sh")}" 를 실행하세요`;
  const loaded = readPackagesManifest(o);
  if (!loaded.ok) {
    return {
      id: "companion-packages",
      status: "warn",
      label: "표준 패키지 동기화",
      detail: loaded.error,
      fix: "저장소의 config/packages.json을 확인하세요",
    };
  }
  const expectedRaw = loaded.manifest.packages;
  if (!Array.isArray(expectedRaw)) {
    return {
      id: "companion-packages",
      status: "warn",
      label: "표준 패키지 동기화",
      detail: "config/packages.json의 packages가 배열이 아님",
      fix: "저장소의 config/packages.json을 확인하세요",
    };
  }

  const expected = [];
  const invalidSpecs = [];
  for (const item of expectedRaw) {
    const source = typeof item === "string" ? item : item && typeof item === "object" && typeof item.source === "string" ? item.source : null;
    if (!source || !isValidPackageSpec(source)) {
      invalidSpecs.push(String(source ?? item));
      continue;
    }
    const idInfo = parsePackageIdentity(source);
    if (!idInfo) {
      invalidSpecs.push(source);
      continue;
    }
    const options = {};
    let hasOptions = false;
    if (item && typeof item === "object") {
      for (const key of RESOURCE_FILTER_KEYS) {
        if (Array.isArray(item[key])) {
          options[key] = item[key];
          hasOptions = true;
        }
      }
    }
    expected.push({ source, idInfo, options: hasOptions ? options : null });
  }

  if (invalidSpecs.length > 0) {
    return {
      id: "companion-packages",
      status: "warn",
      label: "표준 패키지 동기화",
      detail: `config/packages.json에 유효하지 않은 패키지 스펙 ${invalidSpecs.length}개: ${invalidSpecs.join(", ")}`,
      fix: "config/packages.json의 패키지 스펙을 확인하세요",
    };
  }

  const settingsFile = path.join(o.agentDir, "settings.json");
  let rawSettings;
  try {
    rawSettings = fs.readFileSync(settingsFile, "utf8");
  } catch {
    return {
      id: "companion-packages",
      status: "warn",
      label: "표준 패키지 동기화",
      detail: `${settingsFile} 없음 (표준 패키지 ${expected.length}개 미설치)`,
      fix: fixText,
    };
  }
  let settings;
  try {
    settings = JSON.parse(rawSettings);
  } catch (e) {
    return {
      id: "companion-packages",
      status: "warn",
      label: "표준 패키지 동기화",
      detail: `settings.json 파싱 실패 (${e.message})`,
      fix: fixText,
    };
  }
  if (!Array.isArray(settings?.packages)) {
    return {
      id: "companion-packages",
      status: "warn",
      label: "표준 패키지 동기화",
      detail: "settings.json에서 packages 배열을 찾지 못함",
      fix: fixText,
    };
  }

  const actualById = new Map();
  for (const entry of settings.packages) {
    const src = typeof entry === "string" ? entry : entry && typeof entry === "object" && typeof entry.source === "string" ? entry.source : null;
    if (!src) continue;
    const parsed = parsePackageIdentity(src);
    if (parsed && !actualById.has(parsed.id)) {
      actualById.set(parsed.id, { entry, parsed });
    }
  }

  const missing = [];
  const pinMismatch = [];
  const optionMismatch = [];
  for (const exp of expected) {
    const actual = actualById.get(exp.idInfo.id);
    if (!actual) {
      missing.push(exp.idInfo.label);
      continue;
    }
    if (exp.idInfo.ref !== undefined && actual.parsed.ref !== exp.idInfo.ref) {
      pinMismatch.push(exp.idInfo.label);
    }
    if (exp.options) {
      const obj = typeof actual.entry === "object" && actual.entry !== null ? actual.entry : null;
      const optOk =
        obj !== null &&
        Object.entries(exp.options).every(([k, arr]) => stringArraysEqual(obj[k], arr));
      if (!optOk) optionMismatch.push(exp.idInfo.label);
    }
  }

  const problems = [];
  if (missing.length > 0) problems.push(`누락 ${missing.length}개(${missing.join(", ")})`);
  if (pinMismatch.length > 0) problems.push(`핀 불일치 ${pinMismatch.length}개(${pinMismatch.join(", ")})`);
  if (optionMismatch.length > 0) problems.push(`옵션 불일치 ${optionMismatch.length}개(${optionMismatch.join(", ")})`);

  if (problems.length === 0) {
    return {
      id: "companion-packages",
      status: "pass",
      label: "표준 패키지 동기화",
      detail: `표준 패키지 ${expected.length}개 모두 일치`,
    };
  }
  return {
    id: "companion-packages",
    status: "warn",
    label: "표준 패키지 동기화",
    detail: problems.join("; "),
    fix: fixText,
  };
}

function checkMemoryStore(o) {
  const dir = path.join(o.home, ".xiegent", "memory");
  let stat = null;
  try {
    stat = fs.statSync(dir);
  } catch {
    stat = null;
  }
  if (stat) {
    return {
      id: "memory-store",
      status: "pass",
      label: "메모리 저장소",
      detail: `${dir} 존재`,
    };
  }
  return {
    id: "memory-store",
    status: "info",
    label: "메모리 저장소",
    detail: `${dir} 없음 — 첫 실행 때 자동 생성됨`,
  };
}

// 어떤 검사도 예외로 죽지 않게 감싼다. 읽기 실패는 해당 항목 warn/fail로 바꾼다.
export function runChecks(opts = {}) {
  const o = resolveOpts(opts);
  const checks = [
    checkNodeVersion,
    checkPiBinary,
    checkPiVersion,
    checkGitGh,
    checkConfigSymlinks,
    checkModelsJson,
    checkLinkedConfigJson,
    checkDuplicateCopies,
    checkPackageRegistered,
    checkCompanionPackages,
    checkMemoryStore,
  ];
  return checks.map((fn) => {
    try {
      return fn(o);
    } catch (e) {
      return {
        id: "unknown",
        status: "warn",
        label: "검사 오류",
        detail: `검사 중 오류 발생: ${e?.message ?? e}`,
      };
    }
  });
}

const STATUS_MARKS = {
  pass: "PASS",
  warn: "WARN",
  fail: "FAIL",
  info: "INFO",
};

export function formatHuman(results) {
  return results
    .map((r) => {
      const mark = STATUS_MARKS[r.status] ?? r.status;
      const head = `[${mark}] ${r.label}${r.detail ? `: ${r.detail}` : ""}`;
      if (r.fix) return `${head}\n  고치는 법: ${r.fix}`;
      return head;
    })
    .join("\n");
}

export function exitCodeFor(results) {
  return results.some((r) => r.status === "fail") ? 1 : 0;
}

const invokedAs = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedAs === fileURLToPath(import.meta.url)) {
  const results = runChecks();
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    console.log(formatHuman(results));
  }
  process.exitCode = exitCodeFor(results);
}
