import type { UiLanguage } from "../../shared/ui-language.ts";

/** Translate templates, never the command output, package names or error text supplied to them. */
export const ENV_SYNC_TEXT = {
	description: {
		ko: "xiegent 표준 패키지와 최소 pi 버전 확인 및 동기화 (/xiegent-sync [--check|--export])",
		en: "Check or sync xiegent standard packages and minimum pi version (/xiegent-sync [--check|--export])",
	},
	usage: { ko: "사용법: /xiegent-sync [--check | --export]", en: "Usage: /xiegent-sync [--check | --export]" },
	error: { ko: "오류", en: "Error" },
	exportFailed: { ko: "--export 실패: {reason}", en: "--export failed: {reason}" },
	exportEmpty: {
		ko: "--export: 추가 후보 없음 (settings.json의 유효한 npm:/git: 패키지가 모두 config/packages.json에 포함됨)",
		en: "--export: No candidates (all valid npm:/git: packages in settings.json are already listed in config/packages.json)",
	},
	exportList: { ko: "--export 후보 {count}개:", en: "--export candidates ({count}):" },
	exitCode: { ko: "종료 코드 {code}", en: "Exit code {code}" },
	readFailed: { ko: "{file} 읽기 실패 ({reason})", en: "Could not read {file} ({reason})" },
	parseFailed: { ko: "{file} 파싱 실패 ({reason})", en: "Could not parse {file} ({reason})" },
	badManifest: { ko: "config/packages.json 형식이 객체가 아님", en: "config/packages.json must contain an object" },
	badSettings: { ko: "settings.json 최상위가 객체가 아님", en: "settings.json must contain an object" },
	badVersion: { ko: "config/packages.json의 minPiVersion이 유효하지 않음 ({value})", en: "Invalid minPiVersion in config/packages.json ({value})" },
	badPackages: { ko: "{file}의 packages가 배열이 아님", en: "packages in {file} must be an array" },
	manifestError: { ko: "config/packages.json 오류", en: "Error in config/packages.json" },
	versionFormat: { ko: "버전 형식 해석 불가", en: "Unrecognized version format" },
	more: { ko: "{labels} 외 {count}개", en: "{labels} and {count} more" },
	checkHint: { ko: "{reason} — /xiegent-sync --check 로 확인", en: "{reason} — run /xiegent-sync --check for details" },
	settingsWarning: { ko: "settings.json 주의({reason})", en: "settings.json warning ({reason})" },
	invalid: { ko: "비정상 스펙 {count}개", en: "Invalid specs: {count}" },
	missing: { ko: "누락 패키지 {count}개({labels})", en: "Missing packages: {count} ({labels})" },
	pins: { ko: "핀 불일치 {count}개({labels})", en: "Pin mismatches: {count} ({labels})" },
	options: { ko: "옵션 불일치 {count}개({labels})", en: "Option mismatches: {count} ({labels})" },
	outdated: { ko: "pi 구버전({version} < {min})", en: "Outdated pi ({version} < {min})" },
	unknown: { ko: "pi 버전 확인 불가({reason})", en: "Could not determine pi version ({reason})" },
	syncHint: { ko: "{details} — /xiegent-sync 로 동기화", en: "{details} — run /xiegent-sync to sync" },
	checkFailed: { ko: "진단 실패: {reason}", en: "Check failed: {reason}" },
	checkOutdated: { ko: "{version} (< 최소 {min}, pi update --self 권장)", en: "{version} (< minimum {min}, run pi update --self)" },
	checkUnknown: { ko: "확인 불가 ({reason})", en: "version unknown ({reason})" },
	check: { ko: "진단: pi {version}", en: "Check: pi {version}" },
	settingsError: { ko: "settings.json 오류: {reason}", en: "settings.json error: {reason}" },
	settingsMissing: { ko: "settings.json 없음 (동기화 시 생성됨)", en: "No settings.json (created on sync)" },
	checkInvalid: { ko: "거부된 스펙({count}): {items}", en: "Rejected specs ({count}): {items}" },
	checkMissing: { ko: "누락 패키지({count}): {items}", en: "Missing packages ({count}): {items}" },
	checkPins: { ko: "핀 불일치({count}): {items}", en: "Pin mismatches ({count}): {items}" },
	checkOptions: { ko: "옵션 불일치({count}): {items}", en: "Option mismatches ({count}): {items}" },
	checkOk: {
		ko: "표준 패키지 {count}개 모두 동기화됨 (로컬/사용자 패키지 {preserved}개 보존)",
		en: "All standard packages in sync ({count}); local/user packages preserved: {preserved}",
	},
	syncFailed: { ko: "실패: {reason}", en: "Failed: {reason}" },
	stopped: { ko: "중단: {reason} (데이터 보호를 위해 settings.json을 수정하지 않음)", en: "Stopped: {reason} (settings.json was not modified to protect your data)" },
	rejected: { ko: "허용 목록 검증 거부", en: "Rejected by allowlist" },
	afterInstall: { ko: "설치 후 settings.json 읽기 오류: {reason}", en: "Could not read settings.json after installation: {reason}" },
	installed: { ko: "설치/갱신 {count}개", en: "Installed or updated: {count}" },
	aligned: { ko: "옵션 정렬 {count}개", en: "Options aligned: {count}" },
	backup: { ko: "백업: {file}", en: "backup: {file}" },
	skipped: { ko: "허용 목록 거부 {count}개({items})", en: "Rejected by allowlist: {count} ({items})" },
	failed: { ko: "실패 {count}개({items})", en: "Failed: {count} ({items})" },
	inSync: { ko: "이미 동기화됨", en: "Already in sync" },
	reload: { ko: "/reload 실행 (의존 패키지 변경 시 pi-bolt 완전 재시작 필요)", en: "Run /reload (restart pi-bolt fully if dependencies changed)" },
	update: { ko: "{details} — 'pi update --self' 실행 권장", en: "{details} — run 'pi update --self'" },
	hints: { ko: "안내: {details}", en: "Next: {details}" },
} as const satisfies Record<string, Record<UiLanguage, string>>;

type Messages = typeof ENV_SYNC_TEXT;
type Fields<S extends string> = S extends `${string}{${infer Field}}${infer Rest}` ? Field | Fields<Rest> : never;
type Params<K extends keyof Messages> = Fields<Messages[K]["en"]>;
export type SyncText = ReturnType<typeof syncText>;

export function syncText(language: UiLanguage) {
	return <K extends keyof Messages>(key: K, ...args: Params<K> extends never ? [] : [Record<Params<K>, string | number>]): string => {
		const template = ENV_SYNC_TEXT[key][language];
		const values: Record<string, string | number> | undefined = args[0];
		return values ? template.replace(/\{(\w+)\}/g, (_, field) => String(values[field])) : template;
	};
}
