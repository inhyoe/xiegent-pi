import { RECALL_ENTRY } from "./recall-carry.ts";

const FEEDBACK = "xiegent-memory:feedback";
const DEFERRAL = "xiegent-memory:deferral";

export type Append = (customType: string, data: unknown) => void;

function isRating(value: unknown): value is "helpful" | "irrelevant" | "repeated" {
	return value === "helpful" || value === "irrelevant" || value === "repeated";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tryAppend(append: Append | undefined, customType: string, data: unknown): boolean {
	if (!append) return false;
	try {
		append(customType, data);
		return true;
	} catch {
		return false;
	}
}

export function recordDeferral(append: Append | undefined): void {
	tryAppend(append, DEFERRAL, {});
}

export function handleEffectiveness(
	args: string,
	entries: readonly unknown[],
	append: Append | undefined,
	language: "ko" | "en",
	latestUnrecorded = false,
): string | undefined {
	const [command, rating, extra] = args.trim().split(/\s+/);
	if (command !== "feedback" && command !== "stats") return undefined;
	const ko = language === "ko";
	if (command === "stats" ? rating !== undefined : !isRating(rating) || extra !== undefined) {
		return `${ko ? "사용법" : "Usage"}: /memory stats · /memory feedback helpful|irrelevant|repeated`;
	}
	const counts = { helpful: 0, irrelevant: 0, repeated: 0 };
	const ratings = new Map<string, keyof typeof counts>();
	const seen = new Set<string>();
	let batches = 0;
	let deferrals = 0;
	let latest: string | undefined;
	for (const entry of entries) {
		if (!isRecord(entry) || entry.type !== "custom") continue;
		const { data, id, customType } = entry;
		if (typeof id !== "string" || !/^[\w-]+$/.test(id) || seen.has(id) || !isRecord(data)) continue;
		if (customType === RECALL_ENTRY) {
			const { lines, parentToolCallId } = data;
			if (!Array.isArray(lines) || !lines.length || !lines.every((line) => typeof line === "string" && line.trim())) continue;
			if (parentToolCallId !== undefined && typeof parentToolCallId !== "string") continue;
			batches++;
			latest = id;
		} else if (customType === FEEDBACK && latest && data.recallId === latest && isRating(data.rating)) {
			ratings.set(latest, data.rating);
		} else if (customType === DEFERRAL && Object.keys(data).length === 0) {
			deferrals++;
		} else continue;
		seen.add(id);
	}
	if (command === "feedback") {
		// A shown batch without an entry is the latest one; rating the previous entry would misattribute it.
		if (latestUnrecorded) {
			return ko ? "가장 최근 검색 알림 묶음이 기록되지 않아 평가하지 않았습니다." : "The latest recall batch was not recorded, so nothing was rated.";
		}
		if (!latest) return ko ? "이 가지에 평가할 검색 알림 묶음이 없습니다." : "No recall batch to rate on this branch.";
		if (!tryAppend(append, FEEDBACK, { recallId: latest, rating })) {
			return ko ? "평가를 기록할 수 없습니다." : "Could not record feedback.";
		}
		return ko ? "평가를 기록했습니다." : "Feedback recorded.";
	}
	for (const value of ratings.values()) counts[value]++;
	const { helpful, irrelevant, repeated } = counts;
	const unrated = batches - ratings.size;
	return ko
		? `현재 가지의 검색 알림 묶음: ${batches}\n직접 평가 — 도움: ${helpful} · 무관: ${irrelevant} · 같은 실수 재발: ${repeated} · 미평가: ${unrated}\n선별 보류: ${deferrals} (기록된 항목만)`
		: `Current branch recall batches: ${batches}\nDirect feedback — Helpful: ${helpful} · Irrelevant: ${irrelevant} · Same mistake repeated: ${repeated} · Unrated: ${unrated}\nSelective deferrals: ${deferrals} (recorded entries only)`;
}
