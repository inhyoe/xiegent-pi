/**
 * telegram-skill-menu
 *
 * Telegram 채팅에서 "/" 를 누르면 Pi 스킬 목록이 명령 힌트로 보이게 한다.
 * 스킬 명령을 고르면 "그 스킬 파일을 읽고 따르라"는 일반 프롬프트가 큐에 들어간다.
 *
 * 설정(선택): <PI_CODING_AGENT_DIR 또는 ~/.pi/agent>/telegram-skill-menu.json
 *   { "include": ["skill-a", ...], "exclude": ["skill-b", ...], "maxSkills": 50 }
 *   include 가 비어 있지 않으면 그 스킬만 등록한다. exclude 는 기본 제외 목록에 더해진다.
 *   maxSkills 는 메뉴에 올릴 스킬 수 상한(기본 및 최대 50)이다.
 *
 * Telegram Bot API 명령 목록은 최대 100개다. 초과하면 setMyCommands 가 통째로 실패하고
 * 힌트가 하나도 안 보인다(BOT_COMMANDS_TOO_MUCH, 2026-10-18 확인). 그래서 스킬은
 * maxSkills 개까지만 등록한다. 기본 명령 7개 + reload 1개 + 스킬 50개 = 58개로 여유를 둔다.
 * 메뉴 반영: 등록 후 Telegram 에서 /start 를 한 번 보내면 명령 목록이 갱신된다.
 *
 * Telegram /reload: Pi 의 /reload 와 같다(확장·스킬·설정 다시 불러오기).
 *   Telegram 명령 처리기는 ctx.reload() 를 부를 수 없다. 그래서 공식 예제(reload-runtime.ts)처럼
 *   확장 명령으로 해석하도록 요청하고, /tg-skill-reload 에서 idle 을 기다린다.
 *   다시 불러온 뒤 같은 Telegram 메시지가 재처리돼도 반복되지 않게 90초 안의 중복 요청은 막는다.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { taskDepth } from "../shared/task-env.ts";

const TELEGRAM_COMMANDS_SPECIFIER = "@llblab/pi-telegram/commands";
const MAX_SKILL_COMMANDS = 50; // Telegram 100개 한도 중 기본 명령과 다른 확장 몫을 남긴다.
const RESERVED = new Set([
  "stop", "name", "new", "abort", "next", "continue", "status", "queue",
  "compact", "model", "thinking", "settings", "help", "start", "reload",
]);
// 자동으로 쓰이는 내부용 스킬은 기본으로 메뉴에서 뺀다.
const DEFAULT_EXCLUDE = new Set([
  "context-mode", "ctx-purge", "ctx-insight", "ctx-upgrade", "ctx-search",
  "ctx-doctor", "ctx-stats", "ctx-index",
  "telegram-bridge", "generated-control-surface", "generative-apps",
  "hive-spawn-templates", "hive-consensus", "hive-workflow", "worker",
  "show-me",
]);
const DISPOSERS_KEY = "__telegramSkillMenuDisposers";

const RELOAD_PI_COMMAND = "tg-skill-reload";
const RELOAD_COOLDOWN_MS = 90_000;
const RELOAD_DELAY_MS = 2_000; // pi-telegram 이 지금 메시지 처리를 끝낼 시간

type Registration = {
  name: string;
  description?: string;
  showInMenu?: boolean;
  emoji?: string;
  handler: (ctx: {
    name: string;
    args: string;
    reply(text: string): Promise<void>;
    enqueuePrompt(prompt: string): Promise<void>;
  }) => Promise<void>;
};

function readConfig(agentDir: string): { include: string[]; exclude: string[]; maxSkills: number } {
  const fallback = { include: [], exclude: [], maxSkills: MAX_SKILL_COMMANDS };
  const file = join(agentDir, "telegram-skill-menu.json");
  if (!existsSync(file)) return fallback;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : []);
    const maxSkills = typeof raw.maxSkills === "number" && raw.maxSkills > 0
      ? Math.min(MAX_SKILL_COMMANDS, Math.floor(raw.maxSkills))
      : MAX_SKILL_COMMANDS;
    return { include: list(raw.include), exclude: list(raw.exclude), maxSkills };
  } catch {
    return fallback;
  }
}

function lastReloadAt(stamp: string): number {
  try {
    const v = JSON.parse(readFileSync(stamp, "utf8")).at;
    return typeof v === "number" ? v : 0;
  } catch {
    return 0;
  }
}

function markReload(tmpDir: string, stamp: string): void {
  mkdirSync(tmpDir, { recursive: true });
  writeFileSync(stamp, JSON.stringify({ at: Date.now() }));
}

function toTelegramName(skill: string): string {
  let name = skill.toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "");
  if (!name || RESERVED.has(name)) name = `sk_${name}`;
  return name.slice(0, 32);
}

function shortDescription(text: string | undefined, skill: string): string {
  const oneLine = (text ?? skill).replace(/\s+/g, " ").trim();
  return oneLine.length > 60 ? `${oneLine.slice(0, 59)}…` : oneLine || skill;
}

async function loadRegisterTelegramCommand(agentDir: string): Promise<((r: Registration) => () => void) | undefined> {
  try {
    const mod = (await import(TELEGRAM_COMMANDS_SPECIFIER)) as { registerTelegramCommand?: unknown };
    if (typeof mod.registerTelegramCommand === "function") {
      return mod.registerTelegramCommand as (r: Registration) => () => void;
    }
  } catch {
    // 패키지 이름으로 못 찾으면 설치 경로를 직접 쓴다.
  }
  const file = join(agentDir, "npm", "node_modules", "@llblab", "pi-telegram", "dist", "api", "commands.js");
  if (!existsSync(file)) return undefined;
  try {
    const mod = (await import(pathToFileURL(file).href)) as { registerTelegramCommand?: unknown };
    return typeof mod.registerTelegramCommand === "function"
      ? (mod.registerTelegramCommand as (r: Registration) => () => void)
      : undefined;
  } catch {
    return undefined;
  }
}

function disposePrevious(): void {
  const g = globalThis as Record<string, unknown>;
  const prev = g[DISPOSERS_KEY];
  if (Array.isArray(prev)) {
    for (const off of prev) {
      try {
        (off as () => void)();
      } catch {
        // 이미 해제됨
      }
    }
  }
  g[DISPOSERS_KEY] = [];
}

export default function telegramSkillMenu(pi: ExtensionAPI) {
  if (taskDepth() >= 1) return;
  const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
  const tmpDir = join(agentDir, "tmp");
  const stamp = join(tmpDir, "telegram-skill-menu-reload.json");

  pi.registerCommand(RELOAD_PI_COMMAND, {
    description: "Telegram /reload 용: 확장·스킬·설정 다시 불러오기",
    handler: async (_args, ctx) => {
      // Pi dispatches expanded extension commands before its streaming follow-up queue.
      await ctx.waitForIdle();
      await ctx.reload();
      return;
    },
  });

  pi.on("session_start", async () => {
    const register = await loadRegisterTelegramCommand(agentDir);
    if (!register) return;
    disposePrevious();

    const disposers: Array<() => void> = [];
    const used = new Set<string>();

    try {
      disposers.push(
        register({
          name: "reload",
          description: "확장·스킬·설정 다시 불러오기",
          showInMenu: true,
          emoji: "🔄",
          handler: async (ctx) => {
            if (Date.now() - lastReloadAt(stamp) < RELOAD_COOLDOWN_MS) {
              await ctx.reply("방금 다시 불러왔다. 90초 뒤에 다시 시도해.");
              return;
            }
            markReload(tmpDir, stamp);
            await ctx.reply("다시 불러오는 중. 진행 중인 작업이 끝나면 실행된다. 끝나면 /start 로 메뉴를 갱신해.");
            setTimeout(() => {
              try {
                pi.sendUserMessage(`/${RELOAD_PI_COMMAND}`, { deliverAs: "followUp", expandPromptTemplates: true });
              } catch {
                // 실패하면 터미널에서 /reload 를 쓴다.
              }
            }, RELOAD_DELAY_MS);
          },
        }),
      );
      used.add("reload");
    } catch {
      // 다른 확장이 /reload 를 먼저 등록했으면 건너뛴다.
    }

    const { include, exclude, maxSkills } = readConfig(agentDir);
    const excluded = new Set([...DEFAULT_EXCLUDE, ...exclude]);
    const includeSet = new Set(include);

    const skills = pi
      .getCommands()
      .filter((c) => c.source === "skill")
      .map((c) => ({
        skill: c.name.replace(/^skill:/, ""),
        description: c.description,
        path: c.sourceInfo?.path,
      }))
      .filter((s) => (includeSet.size > 0 ? includeSet.has(s.skill) : !excluded.has(s.skill)))
      .sort((a, b) => a.skill.localeCompare(b.skill));

    let registeredSkills = 0;

    for (const s of skills) {
      if (registeredSkills >= maxSkills) break;
      const name = toTelegramName(s.skill);
      if (used.has(name)) continue;
      try {
        const off = register({
          name,
          description: shortDescription(s.description, s.skill),
          showInMenu: true,
          emoji: "🧩",
          handler: async (ctx) => {
            const where = s.path ? ` 먼저 \`${s.path}\` 를 읽고 그 지시를 따른다.` : "";
            const request = ctx.args.trim() || "(추가 요청 없음. 이 스킬로 할 수 있는 일을 짧게 안내해줘.)";
            await ctx.enqueuePrompt(`\`${s.skill}\` 스킬을 사용해.${where}\n요청: ${request}`);
          },
        });
        used.add(name);
        disposers.push(off);
        registeredSkills++;
      } catch {
        // 이름 충돌(다른 확장이 먼저 등록) 등은 건너뛴다.
      }
    }
    (globalThis as Record<string, unknown>)[DISPOSERS_KEY] = disposers;
  });

  pi.on("session_shutdown", async () => {
    disposePrevious();
  });
}
