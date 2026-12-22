import type { UiLanguage } from "../../shared/ui-language.ts";

type Restart = { count: number; runtime: "pi" | "pi-bolt" };
type Skipped = { count: number; os: string; names: string };

export const startupMessages = {
	ko: {
		manualReload: "xiegent: 비공개 설정을 적용했습니다 — /reload를 실행하세요",
		autoReload: "xiegent: 비공개 설정을 적용했습니다 — 첫 답이 끝나면 자동으로 다시 로드합니다",
		overlayFailed: "xiegent: 비공개 설정을 적용하지 못했습니다 (overlay/ 또는 mcp.local.json 확인) — 이번 시작은 버전 동기화를 건너뜁니다",
		restart: ({ count, runtime }: Restart) => `xiegent: 패키지 ${count}개를 lock 버전으로 갱신했습니다 — ${runtime}를 다시 시작해야 적용됩니다`,
		loginFallback: "xiegent: 로그인 상태를 확인하지 못했습니다 — 공급자 연결에 실패하면 /login을 실행하세요",
		missingLogin: ({ providers }: { providers: string }) => `xiegent: 로그인 필요: ${providers} — /login을 실행하세요`,
		remaining: ({ count }: { count: number }) => ` 외 ${count}개`,
		skipped: ({ count, os, names }: Skipped) => `xiegent: ${os}에서 지원하지 않는 항목 ${count}개를 건너뜁니다 (${names})`,
	},
	en: {
		manualReload: "xiegent: private overlay applied — run /reload",
		autoReload: "xiegent: private overlay applied — reloading automatically after the first reply",
		overlayFailed: "xiegent: private overlay not applied (check overlay/ and mcp.local.json) — skipping version sync this start",
		restart: ({ count, runtime }: Restart) => `xiegent: updated ${count} ${count === 1 ? "package" : "packages"} to locked versions — restart ${runtime} to apply`,
		loginFallback: "xiegent: could not verify local logins — run /login if a provider fails",
		missingLogin: ({ providers }: { providers: string }) => `xiegent: missing login for ${providers} — run /login`,
		remaining: ({ count }: { count: number }) => ` and ${count} more`,
		skipped: ({ count, os, names }: Skipped) => `xiegent: skipped ${count} unsupported ${count === 1 ? "item" : "items"} on ${os} (${names})`,
	},
} satisfies Record<UiLanguage, object>;
