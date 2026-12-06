/**
 * Xiegent parallel-gate: the lead assesses parallelism before working.
 *
 * - Lead only (`PI_TASK_DEPTH` 0); `XIEGENT_PARALLEL_GATE=off` disables it.
 * - `parallel_plan` records the parts of the work (role, files, dependencies).
 * - `tool_call` blocks the lead's first file change, or a task call with two or
 *   more parallel implementer items, until a plan exists; blocks edits while
 *   ready parts are undispatched; and blocks edits to files outside the plan.
 *   Reading, research, devops/qa tasks, and plain git add/commit/push are never blocked;
 *   force push, commit --amend and branch deletion are always blocked.
 * - Light path (R3): a request Jev judges clearly light may skip the plan for up to 3
 *   non-.md edit/write files. Bash and task keep the rules above, and every missing,
 *   late, or failed verdict falls back to the blocking above.
 * - Assignment check (구현 담당 확인): a task call that hands work to backend, frontend, designer
 *   or planner is blocked until, in the current request, the lead has asked the user with ask_user
 *   whether the lead does it or it is split (both options in the question), or the user's own
 *   prompt already said who does it ("자율적으로", "나눠서", "어려운 작업", "직접 해"). Lead-only work
 *   needs no question: the plan already caps it at 3 non-.md files. A resumed task passes.
 *   `XIEGENT_ASSIGNMENT_GATE=off` disables it (the test preload sets that by default).
 * - Pure logic lives in gate.ts and light-verdict.ts (no pi imports); this file only wires it to pi.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	emptyGateState,
	FORCED_GIT_REASON,
	formatPlan,
	gateToolCall,
	gitForcesOrAmends,
	isTempLightKey,
	LEAD_FILE_LIMIT,
	lightFileKey,
	LIGHT_LIMIT_REASON,
	markDispatched,
	resolveGatePath,
	validatePlan,
	type GateState,
} from "./gate.ts";
import { classifyDifficulty, isLightDecision, type RouteDecision } from "../../xiegent-review/jev/difficulty.ts";
import { classifyJev } from "../../shared/jev-fallback.ts";
import { emptyLightMemory, judgeLightMessage, keepRecent, keptMessage, RECENT_MAX, type LightDeps, type LightMemory } from "./light-verdict.ts";
import { isOff } from "../../shared/flags.ts";
import {
	isOrcaWorker,
	isOrcaWorkerDelegationBlocked,
	ORCA_WORKER_DELEGATION_BLOCK_REASON,
	syncOrcaWorkerFromPrompt,
} from "../../shared/orca-worker.ts";
import { findOrcaDelegation, isOrcaRedelegationAllowed, orcaDelegationReason } from "../../shared/orca-delegation.ts";
import { asShellToolCall } from "../../shared/shell-call.ts";
import { isShortAnswer } from "../../shared/short-answer.ts";
import { taskDepth } from "../../shared/task-env.ts";

const TOOL_DESCRIPTION = [
	"Call this before the first file change (edit, write, mutating bash) or a task call that sends two or more backend/frontend/designer/planner items in one batch in each request; reading, research, one implementer task, and devops/qa tasks never need it.",
	"List the independent parts of the work with the role, files, and dependencies of each, keeping at most 3 non-.md files for the lead and delegating the rest. Parts that share decisions or files are one part for one implementer: do not split one feature across implementers.",
	"Dispatch every ready part in one task call with [Pn] in each description before editing anything yourself.",
	"A single-part plan is normal when the work is one feature; serialReason is optional.",
].join(" ");

/**
 * Bash forms named in the gate-forms hint. tests/gate-forms-hint.test.mjs checks every pass
 * example is read-only and every blocked example is a change under isReadOnlyBash, so the
 * hint cannot drift from the checker that parallel-gate, clarify-gate and retro-gate share.
 */
export const GATE_HINT_PASS_EXAMPLES: readonly string[] = [
	"rg -n foo docs -g '*.md'",
	"timeout 60 rg -n foo src",
	"for f in a b; do echo $f; done",
	"git status --short | head -20",
	"tasklist",
	"date +%H:%M",
];
export const GATE_HINT_BLOCKED_EXAMPLES: readonly string[] = [
	"pi-bolt --version",
	"node -e 'console.log(1)'",
	'tasklist //FI "IMAGENAME eq pi-bolt.exe"',
	"git fetch",
	"X=1 rg foo .",
	"find . -name '*.ts' | xargs rg foo",
	"rg foo docs/*.md",
	"rg foo ~/.pi",
	'for s in a b; do rg -l "$s" .; done',
	"git diff --stat $(git rev-list -1 HEAD) HEAD",
];

const quoteAll = (cmds: readonly string[]): string => cmds.map((c) => `\`${c}\``).join(", ");

/**
 * Static system-prompt rule naming the bash forms the gates block (2026-11-22 experiment:
 * 14 blocks in 8 runs with no hint, 10 in 24 with this rule, 5 in 24 with this rule plus
 * GATE_HINT_MESSAGE on each request).
 */
export const GATE_FORMS_GUIDELINE = [
	"Until you call parallel_plan, submit the clarify verdict, or save a pending retro, the gates run a bash command only when the read-only checker accepts every part of it.",
	`Plain reads pass, also inside pipes, \`;\`, \`&&\`, \`for\` loops, \`cd X &&\`, \`2>/dev/null\`, and after \`timeout N\`, for example: ${quoteAll(GATE_HINT_PASS_EXAMPLES)}.`,
	"These count as a change and are blocked: a program the checker does not know (pi-bolt, aside.exe, firebase, `node -e`, `python -c`, tasklist with options); git fetch, pull, or checkout; a variable assignment in front of a command; xargs with a target other than cat, wc, or echo; and `~`, `$`, a backtick, or a glob in an argument of rg, find, sed, awk, or git, loop variables included.",
	`Blocked examples: ${quoteAll(GATE_HINT_BLOCKED_EXAMPLES)}.`,
	"Write such reads with literal values (`-g '*.md'`, absolute paths), count or aggregate many files with ctx_execute (language javascript) when available, and when the work needs a blocked form, do the gate step first instead of retrying variants.",
].join(" ");

/** Short reminder attached to each new user request, right before the first tool call. */
export const GATE_HINT_MESSAGE =
	"[gate-hint] 게이트 단계(parallel_plan·판정·회고 저장) 전에는 bash의 모든 부분이 알려진 읽기여야 실행된다. 막히는 것: 모르는 프로그램(pi-bolt·node -e·python -c·옵션 붙은 tasklist), git fetch/pull/checkout, 명령 앞 X=1 할당, cat·wc·echo 외 xargs, rg·find·sed·awk·git 인자 안의 ~·$·백틱·글롭(루프 변수 \"$s\" 포함). 대신 -g '*.md'와 절대 경로를 쓴다.";
export const GATE_HINT_CUSTOM_TYPE = "xiegent-gate-hint";

const GUIDELINES = [
	"Before the first file change (edit, write, mutating bash) or a task call with two or more backend/frontend/designer/planner items in this request, call parallel_plan: list the parts with the role, files, and dependencies of each (one part is normal when the work is one feature). Reading, research, a single implementer task, devops/qa tasks, and plain git add/commit/push are never blocked.",
	"가벼운 요청으로 판정되면 .md 제외 3파일까지는 계획 없이 고칠 수 있다.",
	"작은 작업(.md 제외 3파일 이하, 가드·비밀·인증 아님)은 조사 하위작업·설계 문서·리뷰어 없이 리드가 직접 고치고, 바꾼 모듈을 쓰는 시험과 typecheck만 돌린 뒤 올린다(전체 검증은 CI).",
	"After the plan, dispatch every ready part (no dependency, another role) in one task call with [Pn] in each description before editing anything.",
	"Edit only files of your own lead parts (at most 3 non-.md files in total) or of parts already dispatched; anything else needs a new parallel_plan call.",
	"A force push, commit --amend, or branch deletion is always blocked: fix it with a new commit.",
	"Read-only data analysis (counting, filtering, or aggregating logs, JSON, or session JSONL files) needs no parallel_plan: use read, grep, or find, or ctx_execute with language javascript when that tool is available. Do not write scripts to temp files or pipe heredocs into node or python through bash for this: the gates count those as file changes and block them.",
	GATE_FORMS_GUIDELINE,
	...(process.platform === "win32" ? ["On Windows, do not use ctx_execute with language shell or ctx_batch_execute: their shell processes hang."] : []),
];

/** Roles whose task items need the assignment question first. */
export const ASSIGNMENT_ROLES = new Set(["backend", "frontend", "designer", "planner"]);
export type AssignmentInstruction = "autonomous" | "split" | "direct";
// '묻지 마(라|세요|요)' (#128) settles it only as an instruction to the lead, not as words of the work itself:
// - not with an object before it ('비밀번호를 다시 묻지 마', '경로를 묻지 마'): that names what the product must not ask;
// - not when a Hangul letter follows ('묻지 마라고 하면', '묻지 마시고'): the phrase goes on as another word;
// - not when a closing quote follows ("'다시 묻지 마' 체크박스"): quoted text names a label, it does not instruct.
const DONT_ASK = /묻지(?<![을를]\s{1,4}(?:다시\s{1,4})?묻지)(?:\s*마라|\s+마(?:세요|요)?)(?![가-힣'"’”」』`])/.source;
// '하위(에이전트)로 분리' (#128, the gate's own option title) settles it unless it describes a structure:
// '상위와 하위로 분리…' (an upper/lower pair) or an attributive or passive form ('분리하는 함수', '분리된 구조', '분리할까요').
const SPLIT_TO_CHILD = /하위(?<!상위\s{0,2}(?:와|과|및|랑|하고|[·,/&])?\s{0,2}하위)\s*(?:에이전트)?\s*로\s*분리(?!\s*(?:[된되됨돼]|하는|한|할))/.source;
const AUTONOMOUS_RE = new RegExp(`자율|알아서|자러\\s*(?:가|갈|간)|자고\\s*올|묻지\\s*말고|물어보지\\s*말고|${DONT_ASK}|autonomous|on your own`, "i");
const SPLIT_RE = new RegExp(
	`나눠|나누어|분리해|분리하여|병렬로|하위\\s*(?:에이전트)?\\s*(?:에게|에|로)\\s*(?:맡|넘|위임|시켜)|${SPLIT_TO_CHILD}|서브\\s*에이전트|위임해|어려운\\s*(?:작업|일)|복잡한\\s*(?:작업|일)|\\bdelegate\\b|\\bsplit (?:it|the work)\\b`,
	"i",
);
const DIRECT_RE = /(?:네가|너가|니가|리드가)\s*직접|직접\s*(?:해|하고|하라|고쳐|구현|진행|만들)|do it yourself/i;

/** Who-does-it instruction in the user's own prompt, if any (autonomy is checked first). */
export function assignmentInstruction(prompt: string): AssignmentInstruction | undefined {
	const t = String(prompt ?? "");
	if (AUTONOMOUS_RE.test(t)) return "autonomous";
	if (SPLIT_RE.test(t)) return "split";
	if (DIRECT_RE.test(t)) return "direct";
	return undefined;
}

/** Whether a task call hands new work to an implementer role (resumed items continue earlier work). */
export function implementerDispatch(input: unknown): boolean {
	const o = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
	const items: unknown[] = Array.isArray(o.tasks) && o.tasks.length ? o.tasks : [o];
	return items.some((it) => {
		if (!it || typeof it !== "object") return false;
		const r = it as Record<string, unknown>;
		const resumed = typeof r.resume === "string" && r.resume.trim() !== "";
		return typeof r.subagent_type === "string" && ASSIGNMENT_ROLES.has(r.subagent_type) && !resumed;
	});
}

function collectText(v: unknown, out: string[], depth: number): void {
	// The batch form nests option titles five levels down: input > questions > item > options > option > title.
	if (depth > 8 || out.length > 200) return;
	if (typeof v === "string") out.push(v);
	else if (Array.isArray(v)) for (const x of v) collectText(x, out, depth + 1);
	else if (v && typeof v === "object") for (const x of Object.values(v as Record<string, unknown>)) collectText(x, out, depth + 1);
}

/** An ask_user input that offers both "the lead does it" and "split it". */
export function isAssignmentQuestion(input: unknown): boolean {
	const parts: string[] = [];
	collectText(input, parts, 0);
	const text = parts.join("\n");
	return /리드|직접|\blead\b/i.test(text) && /분리|나눠|나누|하위|위임|\bsplit\b|delegat/i.test(text);
}

export const ASSIGNMENT_REASON =
	"[assignment-gate] 구현을 맡기기 전에 ask_user로 '리드가 직접'과 '하위로 분리' 두 안을 각각의 장점·단점(구간별 시간 합계, 리뷰 여부, 병렬 여부)과 함께 물어라. 추천안은 제목 끝에 ' (추천)', 시간이 지나면 추천안으로 진행한다고 설명에 적는다. 사용자가 이번 요청에서 '자율적으로'(리드 판단), '나눠서'·'어려운 작업'(분리), '직접 해'(리드)처럼 담당을 말했으면 필요 없다. 작은 작업(.md 제외 3파일 이하)은 묻지 말고 리드가 직접 한다.";

/**
 * Appended to the parallel_plan result while the assignment question is still open and the plan hands
 * parts to backend/frontend/designer/planner: the task check only fires after the lead has written the
 * whole brief, so the plan step names it first (11-20~23 logs: 13 task calls were blocked after the brief
 * was written, 10 of them right after a parallel_plan).
 */
function assignmentPlanNotice(parts: readonly { id: string; role: string }[]): string {
	const open = parts.filter((p) => ASSIGNMENT_ROLES.has(p.role));
	if (open.length === 0) return "";
	const list = open.map((p) => `${p.id} ${p.role}`).join(", ");
	return `[assignment-gate 예고] 이 계획의 구현 파트(${list})를 task로 보내기 전에 ask_user로 '리드가 직접'과 '하위로 분리'를 먼저 물어라. 묻기 전에 지시문을 쓰면 task가 막혀 지시문을 다시 써야 한다. 작은 작업(.md 제외 3파일 이하)이면 묻지 말고 리드가 직접 한다.`;
}

const ASSIGNMENT_GUIDELINE =
	"작은 작업(.md 제외 3파일 이하)이 아닌 구현을 backend·frontend·designer·planner에 맡기기 전에, 사용자가 담당을 말하지 않았으면 ask_user로 '리드가 직접'과 '하위로 분리'를 각 장점·단점과 함께 물어 고른 대로 한다. 묻지 않으면 task가 막힌다.";

/** Test seams for the light path (R3). The real extension loading passes none of these. */
export interface GateOptions {
	/** Process env override for tests; defaults to reading `process.env` on each call. */
	env?: NodeJS.ProcessEnv;
	/** Assignment check on/off; absent means on unless XIEGENT_ASSIGNMENT_GATE=off. */
	assignment?: boolean;
	classify?: (text: string) => Promise<RouteDecision | null>;
	/** The two yes/no questions of the follow-up judging ("asks for new work", "separate task"); absent means Jev through the registry. */
	classifyContext?: LightDeps["ask"];
	now?: () => number;
	platform?: NodeJS.Platform;
	realpath?: (p: string) => string;
	setTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
	clearTimeout?: (handle: ReturnType<typeof setTimeout>) => void;
}

/** A verdict is awaited at most until 3 s after its prompt arrived. */
const LIGHT_WAIT_MS = 3000;
const PLAN_STATUS_KEY = "parallel-gate";

type BlockResult = { block: true; reason: string };

export default function xiegentGate(pi: ExtensionAPI, opts?: GateOptions): void {
	const currentEnv = (): NodeJS.ProcessEnv => opts?.env ?? process.env;
	if (taskDepth(currentEnv()) !== 0) return;
	if (isOff("XIEGENT_PARALLEL_GATE", currentEnv())) return;

	const classifyOpt = opts?.classify;
	const nowFn = opts?.now ?? (() => Date.now());
	const platformOpt = opts?.platform;
	const realpathOpt = opts?.realpath;
	const setTimer = opts?.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
	const clearTimer = opts?.clearTimeout ?? ((handle: ReturnType<typeof setTimeout>) => clearTimeout(handle));

	let state: GateState = emptyGateState();
	// Light-mode memory (R3): one verdict per request generation, plus the distinct
	// non-.md files it has allowed. The count resets only when a message starts a task (startLightVerdict).
	let registry: unknown;
	let statusCtx: unknown;
	let requestGen = 0;
	let promptAt = 0;
	let lightDecision: RouteDecision | null | undefined;
	let lightPending: Promise<RouteDecision | null> | null = null;
	let lightEnded = false;
	// What the follow-up judging remembers: the task under way, its rating and the messages since (issue #49).
	let lightMemory: LightMemory = emptyLightMemory();
	let lightSeeded = false;
	const lightFiles = new Set<string>();
	// Assignment check: answered (or settled by the user's own words) for the current request.
	const assignmentOn = (): boolean => opts?.assignment ?? !isOff("XIEGENT_ASSIGNMENT_GATE", currentEnv());
	let assignmentOk = false;

	function captureCtx(ctx: unknown): void {
		try {
			const ui = (ctx as { ui?: { setStatus?: unknown } } | null | undefined)?.ui;
			if (ui && typeof ui.setStatus === "function") statusCtx = ctx;
			registry = (ctx as { modelRegistry?: unknown } | null | undefined)?.modelRegistry ?? registry;
		} catch {
			// A ctx without a registry or UI just leaves the light path off.
		}
	}

	function setPlanStatus(text: string | undefined): void {
		try {
			const ui = (statusCtx as { ui?: { setStatus?: unknown } } | null | undefined)?.ui;
			if (ui && typeof ui.setStatus === "function") {
				(ui.setStatus as (key: string, value: string | undefined) => void).call(ui, PLAN_STATUS_KEY, text);
			}
		} catch {
			// Display only: never fail a turn over the status line.
		}
	}

	/**
	 * A new extension instance (a resumed session, /reload, a fork) starts with no memory, but the session already holds the user's
	 * earlier messages: they are the context of the first follow-up (a heavy request the model asked about before the reload).
	 * They were never rated here, so they count as unrated messages. Once per instance, from the first prompt on.
	 */
	function seedLightMemory(ctx: unknown): void {
		if (lightSeeded) return;
		lightSeeded = true;
		try {
			const branch = (ctx as { sessionManager?: { getBranch?: () => unknown } } | null | undefined)?.sessionManager?.getBranch?.();
			if (!Array.isArray(branch)) return;
			const earlier: string[] = [];
			for (const entry of branch) {
				const e = entry as { type?: unknown; message?: { role?: unknown; content?: unknown } } | null;
				if (e?.type !== "message" || e.message?.role !== "user") continue;
				const c = e.message.content;
				const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((p: { type?: unknown; text?: unknown } | null) => (p?.type === "text" && typeof p.text === "string" ? p.text : "")).join("\n") : "";
				if (text.trim() === "" || text.trim().startsWith("<")) continue;
				earlier.push(text);
			}
			// Only the first message and the newest ones can stay within the budget: mask and cut just those (a long session
			// costs O(messages) here, not O(messages squared) and not a masking pass over every message).
			const picked = earlier.length > RECENT_MAX + 1 ? [earlier[0], ...earlier.slice(-RECENT_MAX)] : earlier;
			if (picked.length > 0 && lightMemory.recent.length === 0 && lightMemory.anchor === "") lightMemory = { ...lightMemory, recent: keepRecent(picked.map(keptMessage), true) };
		} catch {
			// Memory only: without it the first follow-up is rated like a first message (opens nothing).
		}
	}

	/** Starts one Jev verdict for this prompt without waiting for it; a late answer for an older generation is dropped. */
	function startLightVerdict(prompt: string): void {
		requestGen += 1;
		const gen = requestGen;
		promptAt = nowFn();
		const startedAt = promptAt;
		lightDecision = undefined;
		lightPending = null;
		setPlanStatus(undefined);
		// The message is remembered (masked, then cut) whether or not it can be rated now: a later follow-up is rated with it.
		try {
			const kept = keptMessage(prompt);
			// (A seeded session may already end with this message.)
			if (lightMemory.recent.at(-1) !== kept) lightMemory = { ...lightMemory, recent: keepRecent([...lightMemory.recent, kept], lightMemory.anchor === "") };
		} catch {
			// Memory only: the verdict below still fails closed.
		}
		// No injected classifier and no registry: classifyDifficulty could only answer
		// null, so settle synchronously and keep today's blocking (and sync handlers).
		if (classifyOpt === undefined && !registry) {
			lightDecision = null;
			return;
		}
		let p: Promise<RouteDecision | null>;
		try {
			// The prompt goes to an external classifier: it is masked over the whole text first, then cut (inside judgeLightMessage).
			const deps: LightDeps = {
				difficulty: (text, timeoutMs) => Promise.resolve(classifyOpt ? classifyOpt(text) : classifyDifficulty(text, { registry, timeoutMs })),
				ask: (context, timeoutMs) => {
					if (opts?.classifyContext) return opts.classifyContext(context, timeoutMs);
					if (classifyOpt !== undefined || isOff("XIEGENT_DIFFICULTY", currentEnv()) || !registry) return Promise.resolve(null);
					return classifyJev(registry as never, context, { maxRetries: 0, timeoutMs, signal: AbortSignal.timeout(timeoutMs) });
				},
				now: nowFn,
			};
			p = judgeLightMessage(prompt, lightMemory, deps, startedAt, LIGHT_WAIT_MS).then((outcome) => {
				// A rating that is late, or for an older request, changes nothing: neither the memory nor the file count.
				if (gen === requestGen && nowFn() <= startedAt + LIGHT_WAIT_MS) {
					lightMemory = outcome.next;
					// A new task ends the file count of the task before it; a follow-up goes on with it.
					if (outcome.newTask) lightFiles.clear();
				}
				return outcome.decision;
			});
		} catch {
			lightDecision = null;
			return;
		}
		lightPending = p;
		void p.then(
			(d) => {
				if (gen !== requestGen) return;
				// A verdict arriving after the prompt's 3-second deadline is discarded,
				// however light it looks: it must not re-arm light mode for a later edit
				// of the same request. (One arriving in time stays usable for the turn.)
				if (nowFn() > startedAt + LIGHT_WAIT_MS) d = null;
				lightDecision = d ?? null;
				if (lightPending === p) lightPending = null;
				if (d && !lightEnded) {
					if (isLightDecision(d)) {
						const hard = d.tierProbs?.hard;
						const score = typeof hard === "number" && Number.isFinite(hard) ? (1 - hard).toFixed(2) : "0.00";
						setPlanStatus(`plan: 생략(Jev ${score})`);
					} else {
						setPlanStatus("plan: 필요");
					}
				}
			},
			() => {
				if (gen !== requestGen) return;
				lightDecision = null;
				if (lightPending === p) lightPending = null;
			},
		);
	}

	/**
	 * Light-mode answer for an edit/write that today's gate would block for want of a
	 * plan. Anything but a light verdict keeps the original block, and every failure
	 * inside the light calculation fails closed right here instead of reaching the
	 * allow-on-exception wrapper in the tool_call handler.
	 */
	function lightResult(input: Record<string, unknown>, cwd: string, decision: RouteDecision | null, original: BlockResult): BlockResult | undefined {
		const originalBlock: BlockResult = { block: true, reason: `[parallel-gate] ${original.reason}` };
		try {
			if (!isLightDecision(decision)) return originalBlock;
			const rawPath = input.path;
			if (typeof rawPath !== "string" || rawPath === "") return originalBlock;
			const resolved = resolveGatePath(rawPath, cwd);
			const key = lightFileKey(resolved, { platform: platformOpt, realpath: realpathOpt });
			// .md already passed inside gateToolCall. OS temp files pass here without
			// counting, judged on the realpath-canonical key (isTempLightKey) so a
			// symlink inside temp pointing back at the tree is counted, not exempted.
			if (isTempLightKey(key, cwd, { platform: platformOpt, realpath: realpathOpt })) return undefined;
			if (lightFiles.has(key)) return undefined;
			if (lightFiles.size >= LEAD_FILE_LIMIT) return { block: true, reason: `[parallel-gate] ${LIGHT_LIMIT_REASON}` };
			// Count at the moment of allowing, before the tool runs: a failed edit stays counted.
			lightFiles.add(key);
			return undefined;
		} catch {
			return originalBlock;
		}
	}

	/** Waits for the pending verdict, at most until LIGHT_WAIT_MS after its prompt; never rejects. */
	function lightResultAfterWait(input: Record<string, unknown>, cwd: string, original: BlockResult): Promise<BlockResult | undefined> {
		const originalBlock: BlockResult = { block: true, reason: `[parallel-gate] ${original.reason}` };
		const pending = lightPending;
		const gen = requestGen;
		const startedAt = promptAt;
		if (!pending) return Promise.resolve(lightResult(input, cwd, lightDecision ?? null, original));
		const remaining = startedAt + LIGHT_WAIT_MS - nowFn();
		if (!(remaining > 0)) return Promise.resolve(originalBlock);
		return new Promise<BlockResult | undefined>((resolve) => {
			let done = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const finish = (d: RouteDecision | null): void => {
				if (done) return;
				done = true;
				try {
					if (timer !== undefined) clearTimer(timer);
				} catch {
					// The verdict answer below stands either way.
				}
				const inTime = nowFn() <= startedAt + LIGHT_WAIT_MS;
				resolve(gen === requestGen ? lightResult(input, cwd, inTime ? d : null, original) : originalBlock);
			};
			try {
				timer = setTimer(() => finish(null), remaining);
			} catch {
				finish(null);
				return;
			}
			void pending.then(
				(d) => finish(d ?? null),
				() => finish(null),
			);
		}).catch(() => originalBlock);
	}
	// Task calls whose tool_call was allowed, by toolCallId: a part counts as dispatched only
	// once the tool_result arrives without an error (a rejected call starts no child).
	const pendingTasks = new Map<string, unknown>();

	pi.registerTool<any, unknown>({
		name: "parallel_plan",
		label: "Parallel plan",
		description: TOOL_DESCRIPTION,
		parameters: Type.Object({
			parts: Type.Array(
				Type.Object({
					id: Type.String(),
					role: Type.Union([
						Type.Literal("lead"),
						Type.Literal("backend"),
						Type.Literal("frontend"),
						Type.Literal("designer"),
						Type.Literal("devops"),
						Type.Literal("qa"),
						Type.Literal("reviewer"),
						Type.Literal("explore"),
						Type.Literal("librarian"),
						Type.Literal("security-reviewer"),
						Type.Literal("planner"),
						Type.Literal("debugger"),
					]),
					summary: Type.String(),
					files: Type.Optional(Type.Array(Type.String())),
					dependsOn: Type.Optional(Type.Array(Type.String())),
				}),
			),
			serialReason: Type.Optional(Type.String()),
		}),

		async execute(_id, params, _signal, _onUpdate, ctx) {
			captureCtx(ctx);
			const res = validatePlan(params, new Date());
			if (!res.ok) throw new Error(res.error);
			state = { plan: res.plan, dispatched: [] };
			// Calling the plan ends light mode: today's plan rules take over.
			lightEnded = true;
			setPlanStatus(undefined);
			const notice = !assignmentOk && assignmentOn() ? assignmentPlanNotice(res.plan.parts) : "";
			const text = formatPlan(res.plan, []) + (notice ? `\n${notice}` : "");
			return { content: [{ type: "text", text }], details: undefined };
		},
	});

	pi.on("before_agent_start", (event, ctx) => {
		let hint: { message: { customType: string; content: string; display: false } } | undefined;
		try {
			captureCtx(ctx);
			const prompt = typeof event.prompt === "string" ? event.prompt : "";
			if (syncOrcaWorkerFromPrompt(prompt, currentEnv())) {
				requestGen += 1;
				state = emptyGateState();
				pendingTasks.clear();
				lightFiles.clear();
				lightMemory = emptyLightMemory();
				assignmentOk = false;
				lightPending = null;
				lightDecision = null;
				setPlanStatus(undefined);
				return undefined;
			}
			const trimmed = prompt.trim();
			// Keep the plan for a short follow-up ("continue") or a system-injected
			// message ("<task-question"); a real new request starts a new plan.
			const keepsPlan = trimmed.startsWith("<") || isShortAnswer(prompt);
			if (prompt && !keepsPlan) {
				state = emptyGateState();
				pendingTasks.clear();
				// The light file count does NOT reset here: a message that is only a follow-up ("ok go ahead") is not a new
				// task and must not hand back the 3-file allowance. It resets when the follow-up judging says the message
				// starts a task (startLightVerdict).
				assignmentOk = false;
			}
			// Only the user's own words settle who does the work; injected "<..." messages never do.
			if (trimmed !== "" && !trimmed.startsWith("<") && assignmentInstruction(prompt)) assignmentOk = true;
			const options = event.systemPromptOptions as { promptGuidelines?: string[] } | undefined;
			if (Array.isArray(options?.promptGuidelines)) {
				options.promptGuidelines.push(...GUIDELINES);
				if (assignmentOn()) options.promptGuidelines.push(ASSIGNMENT_GUIDELINE);
			}
			// Every non-"<" user prompt is rated (startLightVerdict), but a message that only answers is rated with the task
			// before it, never alone (issue #49); a short NEW task like "배포해" still gets its own rating.
			if (trimmed !== "" && !trimmed.startsWith("<")) {
				lightEnded = state.plan !== null;
				seedLightMemory(ctx);
				startLightVerdict(prompt);
				// The user's own request gets the blocked-forms reminder; injected "<.." messages do not.
				hint = { message: { customType: GATE_HINT_CUSTOM_TYPE, content: GATE_HINT_MESSAGE, display: false } };
			}
		} catch (e) {
			console.error("[parallel-gate] before_agent_start failed:", e);
		}
		return hint;
	});

	pi.on("tool_call", (event, ctx) => {
		try {
			captureCtx(ctx);
			if (isOrcaWorker(currentEnv())) {
				if (isOrcaWorkerDelegationBlocked(event.toolName, currentEnv())) {
					return { block: true, reason: ORCA_WORKER_DELEGATION_BLOCK_REASON };
				}
				const call = asShellToolCall(event.toolName, event.input ?? {}, ctx.cwd);
				if (call.toolName === "bash") {
					const command = (call.input as Record<string, unknown>)?.command;
					if (typeof command === "string" && gitForcesOrAmends(command)) {
						return { block: true, reason: `[parallel-gate] ${FORCED_GIT_REASON}` };
					}
					// A worker does not start or hand off Orca work (spec 3.3 D4); the same switch as the task/Agent block opens it.
					if (typeof command === "string" && !isOrcaRedelegationAllowed(currentEnv())) {
						const delegation = findOrcaDelegation(command);
						if (delegation) return { block: true, reason: orcaDelegationReason(delegation.kind) };
					}
				}
				return undefined;
			}
			if (event.toolName === "task" && !assignmentOk && assignmentOn() && implementerDispatch(event.input)) {
				return { block: true, reason: ASSIGNMENT_REASON };
			}
			const call = asShellToolCall(event.toolName, event.input ?? {}, ctx.cwd);
			const cwd = call.cwd ?? ctx.cwd;
			const v = gateToolCall(call.toolName, call.input as Record<string, unknown>, state, cwd);
			if (!v) {
				if (event.toolName === "task") pendingTasks.set(event.toolCallId, event.input ?? {});
				return undefined;
			}
			// Light mode is consulted only where the missing plan would block an
			// edit/write today. Bash and task keep today's answer whatever the verdict.
			const isEditWrite = call.toolName === "edit" || call.toolName === "write";
			if (!isEditWrite || state.plan || lightEnded) return { block: true, reason: `[parallel-gate] ${v.reason}` };
			if (lightDecision !== undefined || !lightPending) {
				return lightResult(call.input as Record<string, unknown>, cwd, lightDecision ?? null, v);
			}
			if (!(promptAt + LIGHT_WAIT_MS - nowFn() > 0)) return { block: true, reason: `[parallel-gate] ${v.reason}` };
			// pi awaits tool_call handlers, so this promise holds the call at most
			// until the prompt's 3-second deadline (lightResultAfterWait never rejects).
			return lightResultAfterWait(call.input as Record<string, unknown>, cwd, v);
		} catch (e) {
			console.error("[parallel-gate] tool_call failed:", e);
			return undefined;
		}
	});

	pi.on("tool_result", (event) => {
		try {
			// An ask_user that offered both "lead" and "split" settles the assignment, whatever the answer
			// (a timeout comes back as cancelled: the question was shown with its default).
			const toolName = (event as { toolName?: unknown }).toolName;
			if (typeof toolName === "string" && toolName.includes("ask_user") && !event.isError && isAssignmentQuestion((event as { input?: unknown }).input)) {
				assignmentOk = true;
			}
			const input = pendingTasks.get(event.toolCallId);
			if (input === undefined) return undefined;
			pendingTasks.delete(event.toolCallId);
			if (!event.isError) state = markDispatched(state, input);
			return undefined;
		} catch (e) {
			console.error("[parallel-gate] tool_result failed:", e);
			return undefined;
		}
	});
}
