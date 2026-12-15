// Setup diagnostics. Built-in Node modules only; no Pi imports.
// Usage: node skills/xiegent-setup/check.mjs [--json]
// Design: docs/specs/2026-10-27-setup-tidy-clarify-design.md, section 1.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Keep the version diagnostic usable on old Node builds without TypeScript support.
const { readUiLanguage } = process.features?.typescript
  ? await import("../../extensions/shared/ui-language.ts")
  : { readUiLanguage: () => "ko" };

export const DIAGNOSTIC_MESSAGES = {
  nodeVersion: { ko: "Node 버전", en: "Node version" },
  nodeVersionUnknown: { ko: "버전을 알 수 없음: {version}", en: "Unrecognized version: {version}" },
  installNode: {
    ko: "Node {minimum} 이상을 설치하세요 (package.json engines 참조)",
    en: "Install Node {minimum} or later (see engines in package.json)",
  },
  meetsMinimum: { ko: "{version} (>= {minimum} 요구 충족)", en: "{version} (meets the minimum of {minimum})" },
  requiresMinimum: { ko: "{version} (>= {minimum} 필요)", en: "{version} (requires {minimum} or later)" },
  upgradeNode: { ko: "Node {minimum} 이상으로 업그레이드하세요", en: "Upgrade Node to {minimum} or later" },
  piExecutable: { ko: "pi 실행 파일", en: "Pi executable" },
  foundBinary: { ko: "{command} 발견: {path}", en: "Found {command}: {path}" },
  missingBinaries: { ko: "{commands} 모두 없음", en: "None found: {commands}" },
  piBolt: { ko: "pi를 먼저 설치하세요. Pi-Bolt 사용자는 PI=pi-bolt 로 실행하세요", en: "Install Pi first. For Pi-Bolt, set PI=pi-bolt." },
  readError: { ko: "{file} 읽기 실패 ({message})", en: "Could not read {file} ({message})" },
  manifestParseError: { ko: "config/packages.json 파싱 실패 ({message})", en: "Could not parse config/packages.json ({message})" },
  manifestShape: { ko: "config/packages.json 형식이 객체가 아님", en: "config/packages.json is not an object" },
  piVersion: { ko: "pi 버전", en: "Pi version" },
  checkManifest: { ko: "저장소의 config/packages.json을 확인하세요", en: "Check config/packages.json in the repository" },
  invalidMinPi: {
    ko: "config/packages.json의 minPiVersion이 유효하지 않음: {version}",
    en: "Invalid minPiVersion in config/packages.json: {version}",
  },
  checkMinPi: { ko: "config/packages.json의 minPiVersion을 확인하세요", en: "Check minPiVersion in config/packages.json" },
  noPiVersion: {
    ko: "pi 실행 파일이 없어 버전을 확인할 수 없음",
    en: "Cannot check the Pi version without the Pi executable",
  },
  installPi: { ko: "pi를 먼저 설치하세요", en: "Install Pi first" },
  piVersionError: { ko: "pi --version 실행 실패 ({message})", en: "pi --version failed ({message})" },
  runPiVersion: { ko: "pi --version 실행 상태를 확인하세요", en: "Check whether pi --version runs" },
  emptyOutput: { ko: "(빈 출력)", en: "(empty output)" },
  unknownPiVersion: { ko: "pi 버전을 해석할 수 없음: {output}", en: "Unrecognized Pi version: {output}" },
  checkPiVersion: { ko: "pi --version 출력을 확인하세요", en: "Check the output of pi --version" },
  belowMinimum: { ko: "{version} (< 최소 요구 {minimum})", en: "{version} (below the minimum of {minimum})" },
  upgradePi: {
    ko: "pi update --self 로 pi를 {minimum} 이상으로 업데이트하세요",
    en: "Run pi update --self to update Pi to {minimum} or later",
  },
  noGit: { ko: "git 없음", en: "git not found" },
  installGit: {
    ko: "git을 설치하세요 (gh는 clone 안내에만 쓰이므로 없어도 됨)",
    en: "Install git. gh is optional and used only for cloning.",
  },
  noGh: {
    ko: "git 발견: {git}, gh 없음 (clone 안내에만 필요)",
    en: "Found git: {git}; gh not found (only needed for cloning)",
  },
  linkMissing: { ko: "{name}: 링크 없음", en: "{name}: missing link" },
  notLink: { ko: "{name}: 심볼릭 링크가 아님", en: "{name}: not a symlink" },
  unreadableLink: { ko: "{name}: 링크 대상 읽기 실패", en: "{name}: could not read the link target" },
  otherTarget: { ko: "{name}: 다른 곳을 가리킴 ({target})", en: "{name}: points elsewhere ({target})" },
  configLinks: { ko: "설정 심볼릭 링크", en: "Configuration symlinks" },
  linksOk: { ko: "4개 링크가 config/를 가리킴 ({names})", en: "All four links point to config/ ({names})" },
  rerunInstall: { ko: "install.sh를 다시 실행하세요: bash \"{install}\"", en: "Run the installer again: bash \"{install}\"" },
  fileMissing: { ko: "{file} 없음", en: "Missing: {file}" },
  jsonError: { ko: "JSON 파싱 실패: {message}", en: "Could not parse JSON: {message}" },
  repairModels: {
    ko: "models.json을 고치거나 config/models.example.json과 비교하세요",
    en: "Repair models.json or compare it with config/models.example.json",
  },
  badMode: { ko: "파싱 가능하나 권한이 {mode} (600 권장)", en: "Valid JSON, permissions {mode} (600 recommended)" },
  modeUnknown: { ko: "파싱 가능하나 권한 확인 실패", en: "Valid JSON, but could not check permissions" },
  modelsOk: { ko: "존재 + 파싱 가능 + 권한 600", en: "Present, valid JSON, permissions 600" },
  configUnreadable: { ko: "{name}: 읽기·파싱 실패 ({message})", en: "{name}: could not read or parse ({message})" },
  linkedConfig: { ko: "링크된 설정 JSON", en: "Linked JSON configuration" },
  configOk: { ko: "{files} 파싱 가능", en: "Valid JSON: {files}" },
  duplicates: { ko: "중복 사본", en: "Duplicate copies" },
  noCopies: { ko: "agentDir에 같은 이름의 사본 없음", en: "No duplicate copies in the agent directory" },
  duplicateTools: { ko: "도구가 두 번 로드됨: {tools}", en: "Tools loaded twice: {tools}" },
  checkCopies: {
    ko: "{agentDir}/extensions/ 및 skills/ 아래 같은 이름의 사본을 지우세요 (install.sh 경고와 동일 기준)",
    en: "Remove duplicate copies under {agentDir}/extensions/ and skills/ (same check as install.sh)",
  },
  packageRegistered: { ko: "pi 패키지 등록", en: "Pi package registration" },
  showPackages: { ko: "pi에서 패키지 목록을 확인하세요", en: "Check the package list in Pi" },
  settingsError: { ko: "settings.json 파싱 실패 ({message})", en: "Could not parse settings.json ({message})" },
  noPackageList: { ko: "settings.json에서 packages 형식을 찾지 못함", en: "No package list found in settings.json" },
  repoRegistered: { ko: "packages에서 저장소 경로 확인: {repo}", en: "Found the repository in packages: {repo}" },
  repoNotRegistered: { ko: "packages에서 저장소 경로({repo})를 찾지 못함", en: "Repository not found in packages: {repo}" },
  syncPackages: {
    ko: "pi에서 /xiegent-sync 를 실행하거나 bash \"{install}\" 를 실행하세요",
    en: "Run /xiegent-sync in Pi or bash \"{install}\"",
  },
  companionPackages: { ko: "표준 패키지 동기화", en: "Companion package sync" },
  manifestPackageList: { ko: "config/packages.json의 packages가 배열이 아님", en: "packages in config/packages.json is not an array" },
  invalidSpecs: {
    ko: "config/packages.json에 유효하지 않은 패키지 스펙 {count}개: {specs}",
    en: "Invalid package specs in config/packages.json: {count} ({specs})",
  },
  checkSpecs: { ko: "config/packages.json의 패키지 스펙을 확인하세요", en: "Check the package specs in config/packages.json" },
  noSettings: {
    ko: "{file} 없음 (표준 패키지 {count}개 미설치)",
    en: "Missing: {file} (companion packages not installed: {count})",
  },
  noPackageArray: { ko: "settings.json에서 packages 배열을 찾지 못함", en: "No packages array found in settings.json" },
  missing: { ko: "누락 {count}개({packages})", en: "Missing: {count} ({packages})" },
  pinMismatch: { ko: "핀 불일치 {count}개({packages})", en: "Pin mismatch: {count} ({packages})" },
  optionMismatch: { ko: "옵션 불일치 {count}개({packages})", en: "Option mismatch: {count} ({packages})" },
  matched: { ko: "표준 패키지 {count}개 모두 일치", en: "All companion packages match ({count})" },
  memory: { ko: "메모리 저장소", en: "Memory store" },
  memoryOk: { ko: "{dir} 존재", en: "Found {dir}" },
  memoryFirstRun: {
    ko: "{dir} 없음 — 첫 실행 때 자동 생성됨",
    en: "{dir} is missing; it will be created on first use",
  },
  checkError: { ko: "검사 오류", en: "Diagnostic error" },
  failedCheck: { ko: "검사 중 오류 발생: {message}", en: "Check failed: {message}" },
  fix: { ko: "고치는 법", en: "Fix" },
};

function diagnosticText(language, key, values) {
  return DIAGNOSTIC_MESSAGES[key][language].replace(/\{([a-zA-Z]+)\}/g, (_, name) => {
    if (!values || !Object.hasOwn(values, name)) throw new Error("Missing diagnostic parameter: " + name);
    return String(values[name]);
  });
}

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
    // No usable shim.
  }
  if (path.basename(binPath).toLowerCase() === "pi.cmd") {
    const launcher = path.join(dir, "pi-launcher.js");
    try {
      if (fs.statSync(launcher).isFile()) return launcher;
    } catch {
      // No launcher.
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
        // Try the next candidate.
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
  const home = (process.platform === "win32" && env.USERPROFILE) || env.HOME || os.homedir();
  const agentDir = opts.agentDir ?? (env.PI_CODING_AGENT_DIR?.trim() || path.join(home, ".pi", "agent"));
  // Setup pins the active session; a standalone run sees the latest private setting.
  const pinned = env.XIEGENT_DIAGNOSTIC_LANGUAGE;
  const language = pinned === "en" || pinned === "ko" ? pinned : readUiLanguage(agentDir);
  return {
    env,
    agentDir,
    language,
    t: (key, values) => diagnosticText(language, key, values),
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
      label: o.t("nodeVersion"),
      detail: o.t("nodeVersionUnknown", { version: raw }),
      fix: o.t("installNode", { minimum: MIN_NODE_VERSION }),
    };
  }
  const ok =
    parsed.major > MIN_NODE_MAJOR ||
    (parsed.major === MIN_NODE_MAJOR && parsed.minor >= MIN_NODE_MINOR);
  if (ok) {
    return {
      id: "node-version",
      status: "pass",
      label: o.t("nodeVersion"),
      detail: o.t("meetsMinimum", { version: raw, minimum: MIN_NODE_VERSION }),
    };
  }
  return {
    id: "node-version",
    status: "fail",
    label: o.t("nodeVersion"),
    detail: o.t("requiresMinimum", { version: raw, minimum: MIN_NODE_VERSION }),
    fix: o.t("upgradeNode", { minimum: MIN_NODE_VERSION }),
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
      label: o.t("piExecutable"),
      detail: o.t("foundBinary", { command: res.cmd, path: res.found }),
    };
  }
  return {
    id: "pi-binary",
    status: "fail",
    label: o.t("piExecutable"),
    detail: o.t("missingBinaries", { commands: res.candidates.join(", ") }),
    fix: o.t("piBolt"),
  };
}

function readPackagesManifest(o) {
  const file = path.join(o.repoDir, "config", "packages.json");
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    return { ok: false, error: o.t("readError", { file, message: e.message }) };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return { ok: false, error: o.t("manifestParseError", { message: e.message }) };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: o.t("manifestShape") };
  }
  return { ok: true, manifest: parsed };
}

function checkPiVersion(o) {
  const loaded = readPackagesManifest(o);
  if (!loaded.ok) {
    return {
      id: "pi-version",
      status: "warn",
      label: o.t("piVersion"),
      detail: loaded.error,
      fix: o.t("checkManifest"),
    };
  }
  const minRaw = loaded.manifest.minPiVersion;
  const minParsed = typeof minRaw === "string" ? parseSemver(minRaw) : null;
  if (!minParsed) {
    return {
      id: "pi-version",
      status: "warn",
      label: o.t("piVersion"),
      detail: o.t("invalidMinPi", { version: String(minRaw) }),
      fix: o.t("checkMinPi"),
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
        label: o.t("piVersion"),
        detail: o.t("noPiVersion"),
        fix: o.t("installPi"),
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
        label: o.t("piVersion"),
        detail: o.t("piVersionError", { message: e?.message ?? e }),
        fix: o.t("runPiVersion"),
      };
    }
  }

  const parsed = parseSemver(rawVersion);
  if (!parsed) {
    return {
      id: "pi-version",
      status: "warn",
      label: o.t("piVersion"),
      detail: o.t("unknownPiVersion", { output: rawVersion.trim() || o.t("emptyOutput") }),
      fix: o.t("checkPiVersion"),
    };
  }
  if (compareSemver(parsed, minParsed) >= 0) {
    return {
      id: "pi-version",
      status: "pass",
      label: o.t("piVersion"),
      detail: o.t("meetsMinimum", { version: parsed.raw, minimum: minParsed.raw }),
    };
  }
  return {
    id: "pi-version",
    status: "warn",
    label: o.t("piVersion"),
    detail: o.t("belowMinimum", { version: parsed.raw, minimum: minParsed.raw }),
    fix: o.t("upgradePi", { minimum: minParsed.raw }),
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
      detail: o.t("noGit"),
      fix: o.t("installGit"),
    };
  }
  if (!gh) {
    return {
      id: "git-gh",
      status: "warn",
      label: "git / gh",
      detail: o.t("noGh", { git }),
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
      problems.push(o.t("linkMissing", { name }));
      continue;
    }
    if (!stat.isSymbolicLink()) {
      problems.push(o.t("notLink", { name }));
      continue;
    }
    let target;
    try {
      target = fs.readlinkSync(linkPath);
    } catch {
      problems.push(o.t("unreadableLink", { name }));
      continue;
    }
    const resolved = path.normalize(
      path.resolve(path.dirname(linkPath), target),
    );
    if (resolved !== path.normalize(expected)) {
      problems.push(o.t("otherTarget", { name, target }));
    }
  }
  if (problems.length === 0) {
    return {
      id: "config-symlinks",
      status: "pass",
      label: o.t("configLinks"),
      detail: o.t("linksOk", { names: LINKED_FILES.join(", ") }),
    };
  }
  return {
    id: "config-symlinks",
    status: "fail",
    label: o.t("configLinks"),
    detail: problems.join("; "),
    fix: o.t("rerunInstall", { install: path.join(o.repoDir, "install.sh") }),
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
      detail: o.t("fileMissing", { file }),
      fix: o.t("rerunInstall", { install: path.join(o.repoDir, "install.sh") }),
    };
  }
  try {
    JSON.parse(raw);
  } catch (e) {
    return {
      id: "models-json",
      status: "fail",
      label: "models.json",
      detail: o.t("jsonError", { message: e.message }),
      fix: o.t("repairModels"),
    };
  }
  try {
    const mode = fs.statSync(file).mode & 0o777;
    if (mode !== 0o600) {
      return {
        id: "models-json",
        status: "warn",
        label: "models.json",
        detail: o.t("badMode", { mode: mode.toString(8) }),
        fix: `chmod 600 "${file}"`,
      };
    }
  } catch {
    return {
      id: "models-json",
      status: "warn",
      label: "models.json",
      detail: o.t("modeUnknown"),
    };
  }
  return {
    id: "models-json",
    status: "pass",
    label: "models.json",
    detail: o.t("modelsOk"),
  };
}

function checkLinkedConfigJson(o) {
  const problems = [];
  for (const name of LINKED_JSON_FILES) {
    const file = path.join(o.agentDir, name);
    try {
      JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      problems.push(o.t("configUnreadable", { name, message: e.message }));
    }
  }
  if (problems.length === 0) {
    return {
      id: "linked-config-json",
      status: "pass",
      label: o.t("linkedConfig"),
      detail: o.t("configOk", { files: LINKED_JSON_FILES.join(", ") }),
    };
  }
  return {
    id: "linked-config-json",
    status: "fail",
    label: o.t("linkedConfig"),
    detail: problems.join("; "),
    fix: o.t("rerunInstall", { install: path.join(o.repoDir, "install.sh") }),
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
      label: o.t("duplicates"),
      detail: o.t("noCopies"),
    };
  }
  return {
    id: "duplicate-copy",
    status: "warn",
    label: o.t("duplicates"),
    detail: o.t("duplicateTools", { tools: dups.join(", ") }),
    fix: o.t("checkCopies", { agentDir: o.agentDir }),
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
      label: o.t("packageRegistered"),
      detail: o.t("fileMissing", { file }),
      fix: o.t("showPackages"),
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return {
      id: "package-registered",
      status: "warn",
      label: o.t("packageRegistered"),
      detail: o.t("settingsError", { message: e.message }),
      fix: o.t("showPackages"),
    };
  }
  const packages = parsed?.packages;
  if (!Array.isArray(packages)) {
    return {
      id: "package-registered",
      status: "warn",
      label: o.t("packageRegistered"),
      detail: o.t("noPackageList"),
      fix: o.t("showPackages"),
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
        // Ignore missing entries.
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
      label: o.t("packageRegistered"),
      detail: o.t("repoRegistered", { repo: want }),
    };
  }
  return {
    id: "package-registered",
    status: "warn",
    label: o.t("packageRegistered"),
    detail: o.t("repoNotRegistered", { repo: want }),
    fix: o.t("showPackages"),
  };
}

function checkCompanionPackages(o) {
  const fixText = o.t("syncPackages", { install: path.join(o.repoDir, "install.sh") });
  const loaded = readPackagesManifest(o);
  if (!loaded.ok) {
    return {
      id: "companion-packages",
      status: "warn",
      label: o.t("companionPackages"),
      detail: loaded.error,
      fix: o.t("checkManifest"),
    };
  }
  const expectedRaw = loaded.manifest.packages;
  if (!Array.isArray(expectedRaw)) {
    return {
      id: "companion-packages",
      status: "warn",
      label: o.t("companionPackages"),
      detail: o.t("manifestPackageList"),
      fix: o.t("checkManifest"),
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
      label: o.t("companionPackages"),
      detail: o.t("invalidSpecs", { count: invalidSpecs.length, specs: invalidSpecs.join(", ") }),
      fix: o.t("checkSpecs"),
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
      label: o.t("companionPackages"),
      detail: o.t("noSettings", { file: settingsFile, count: expected.length }),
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
      label: o.t("companionPackages"),
      detail: o.t("settingsError", { message: e.message }),
      fix: fixText,
    };
  }
  if (!Array.isArray(settings?.packages)) {
    return {
      id: "companion-packages",
      status: "warn",
      label: o.t("companionPackages"),
      detail: o.t("noPackageArray"),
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
  if (missing.length > 0) problems.push(o.t("missing", { count: missing.length, packages: missing.join(", ") }));
  if (pinMismatch.length > 0) problems.push(o.t("pinMismatch", { count: pinMismatch.length, packages: pinMismatch.join(", ") }));
  if (optionMismatch.length > 0) problems.push(o.t("optionMismatch", { count: optionMismatch.length, packages: optionMismatch.join(", ") }));

  if (problems.length === 0) {
    return {
      id: "companion-packages",
      status: "pass",
      label: o.t("companionPackages"),
      detail: o.t("matched", { count: expected.length }),
    };
  }
  return {
    id: "companion-packages",
    status: "warn",
    label: o.t("companionPackages"),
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
      label: o.t("memory"),
      detail: o.t("memoryOk", { dir }),
    };
  }
  return {
    id: "memory-store",
    status: "info",
    label: o.t("memory"),
    detail: o.t("memoryFirstRun", { dir }),
  };
}

// Remember the locale for formatHuman(runChecks(...)) without adding metadata to JSON results.
const runLanguages = new WeakMap();

// An individual diagnostic failure should not stop the remaining checks.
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
  const results = checks.map((fn) => {
    try {
      return fn(o);
    } catch (e) {
      return {
        id: "unknown",
        status: "warn",
        label: o.t("checkError"),
        detail: o.t("failedCheck", { message: e?.message ?? e }),
      };
    }
  });
  runLanguages.set(results, o.language);
  return results;
}

const STATUS_MARKS = {
  pass: "PASS",
  warn: "WARN",
  fail: "FAIL",
  info: "INFO",
};

export function formatHuman(results, language = runLanguages.get(results) ?? "ko") {
  return results
    .map((r) => {
      const mark = STATUS_MARKS[r.status] ?? r.status;
      const head = `[${mark}] ${r.label}${r.detail ? `: ${r.detail}` : ""}`;
      if (r.fix) return `${head}\n  ${DIAGNOSTIC_MESSAGES.fix[language]}: ${r.fix}`;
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
