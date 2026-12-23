/**
 * Leaves out the usage rules of other packages' tools that repeat what the tool itself says.
 *
 * pi puts the guidelines of every tool into the <rules> section of each session. Most lines of pi-ask-user, pi-webfetch,
 * pi-lsp and rpiv-todo say again what the description or the parameters of their own tool say, and every request carries
 * those too. A line goes only when it is word for word one listed here, so a line that a new version adds or rewords stays.
 * Lead only: no child role has the tools of these packages.
 */
import { isChild } from "../../shared/task-env.ts";

/** The lines, word for word, that a tool's own description or parameter texts already say. */
const REPEATED: ReadonlySet<string> = new Set([
	// ask_user
	"Before calling ask_user, gather context with tools (read/web/ref) and pass a short summary via the context field.",
	"Ask one focused question per ask_user call by default.",
	"With questions, put every question inside questions. A top-level question is only shown as the batch heading and is never asked or answered.",
	// webfetch
	"Use webfetch when a specific URL must be retrieved.",
	"Prefer markdown format unless raw HTML or plain text is explicitly needed.",
	"The tool is read-only and does not modify files.",
	// lsp_diagnostics and lsp_fix
	"Use lsp_diagnostics when files need diagnostics from a configured LSP server.",
	// Lost with it: "only when the user asks"; the parameter says only that it is optional and defaults to every matching server.
	"Use the server parameter only when the user asks for a specific configured LSP server or multiple servers match the same extension.",
	"Use lsp_fix for files handled by a configured LSP code-action server.",
	"Use kind when the server needs a specific source action kind such as source.organizeImports.",
	// todo
	"Task status is a 4-state machine: pending → in_progress → completed, plus deleted as a tombstone. Pass activeForm (present-continuous label, e.g. 'researching existing tool') when marking in_progress.",
	`To change a task's status, call update with the task id and the target status, e.g. {"action":"update","id":3,"status":"completed"} or {"action":"update","id":3,"status":"in_progress","activeForm":"writing tests"}. status is the field that changes the task; an update without a mutable field (status or another) is rejected.`,
	"Use blockedBy to express dependencies (A is blocked by B). On create, pass blockedBy as the initial set. On update, use addBlockedBy / removeBlockedBy (additive merge — do not resend the full array). Cycles are rejected.",
	"To create several independent tasks at once, pass create with tasks: [{subject}, ...]. Do not also pass subject. tasks[] cannot blockedBy each other (ids do not exist until the call commits); create the prerequisite first, then the dependent with blockedBy. Dependency chains stay single-create.",
	"list hides tombstoned (deleted) tasks by default; pass includeDeleted:true to see them. Pass status to filter by a single status.",
	// Lost with it: "short and imperative"; the parameter says only "Task subject line".
	"Subject must be short and imperative (e.g. 'Research existing tool'); description is for long-form detail. activeForm is a present-continuous label shown while in_progress.",
]);

interface PiLike {
	on(event: string, handler: (event: any) => unknown): unknown;
}

/** xiegent-ux group entry. */
export default function toolGuidelines(pi: PiLike): void {
	if (isChild()) return;
	pi.on("before_agent_start", (event) => {
		const all: unknown = event?.systemPromptOptions?.toolGuidelines;
		if (!all || typeof all !== "object") return;
		// Every tool, not only those five: pi-claude-code-use registers each one a second time under an mcp__ name.
		for (const [tool, lines] of Object.entries(all)) {
			if (!Array.isArray(lines)) continue;
			(all as Record<string, unknown>)[tool] = lines.filter((line) => typeof line !== "string" || !REPEATED.has(line.trim()));
		}
	});
}
