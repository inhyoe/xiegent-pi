/**
 * Xiegent longcall: 리드(depth 0)가 포그라운드로 폴링하는 bash 호출(포그라운드
 * sleep 합계 60초 이상, while/until 루프 안 sleep, gh run watch/--watch)을 막고
 * bg_run을 쓰라고 한다.
 *
 * - 리드 세션에서만 동작 (`PI_TASK_DEPTH`>=1 이면 등록 안 함).
 * - `XIEGENT_LONGCALL=off` 로 끔.
 * - 대상 도구는 bash와 powershell. 폴링 판정은 gate.ts(순수 로직)이고 절대 던지지 않는다.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isOff } from "../../shared/flags.ts";
import { asShellToolCall, POWERSHELL_TOOL } from "../../shared/shell-call.ts";
import { taskDepth } from "../../shared/task-env.ts";
import { buildLeadPollingReason, detectLeadPolling } from "./gate.ts";

export default function xiegentLongcall(pi: ExtensionAPI): void {
	if (taskDepth() >= 1) return;
	if (isOff("XIEGENT_LONGCALL")) return;
	pi.on("tool_call", (event) => {
		if (event.toolName !== "bash" && event.toolName !== POWERSHELL_TOOL) return undefined;
		const command = (event.input as { command?: unknown } | null | undefined)?.command;
		const cause = detectLeadPolling(event.toolName === POWERSHELL_TOOL ? (asShellToolCall(POWERSHELL_TOOL, event.input, undefined).input as { command: string }).command : command);
		if (cause === undefined) return undefined;
		return { block: true, reason: buildLeadPollingReason(cause, String(command)) };
	});
}
