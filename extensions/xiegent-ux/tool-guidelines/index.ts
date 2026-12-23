/**
 * Leaves out the usage rules of other packages' tools that repeat what the tool itself says.
 *
 * pi puts the guidelines of every tool into the <rules> section of each session. Most lines of pi-ask-user, pi-webfetch,
 * pi-lsp and rpiv-todo say again what the description or the parameters of their own tool say, and every request carries
 * those too. A line goes only when it begins as listed here, so a line that a new version adds or rewords stays.
 */

/** How the lines begin that a tool's own description or parameter texts already say. */
const REPEATED: readonly string[] = [
	// ask_user
	"Before calling ask_user, gather context",
	"Ask one focused question per ask_user call",
	"With questions, put every question inside questions",
	// webfetch
	"Use webfetch when a specific URL must be retrieved",
	"Prefer markdown format unless raw HTML",
	"The tool is read-only and does not modify files",
	// lsp_diagnostics and lsp_fix
	"Use lsp_diagnostics when files need diagnostics",
	// Lost with it: "only when the user asks"; the parameter says only that it is optional and defaults to every matching server.
	"Use the server parameter only when the user asks",
	"Use lsp_fix for files handled by a configured LSP",
	"Use kind when the server needs a specific source action",
	// todo
	"Task status is a 4-state machine",
	"To change a task's status, call update",
	"Use blockedBy to express dependencies",
	"To create several independent tasks at once",
	"list hides tombstoned",
	// Lost with it: "short and imperative"; the parameter says only "Task subject line".
	"Subject must be short and imperative",
];

interface PiLike {
	on(event: string, handler: (event: any) => unknown): unknown;
}

/** xiegent-ux group entry. */
export default function toolGuidelines(pi: PiLike): void {
	pi.on("before_agent_start", (event) => {
		const all: unknown = event?.systemPromptOptions?.toolGuidelines;
		if (!all || typeof all !== "object") return;
		// Every tool, not only those five: pi-claude-code-use registers each one a second time under an mcp__ name.
		for (const [tool, lines] of Object.entries(all)) {
			if (!Array.isArray(lines)) continue;
			(all as Record<string, unknown>)[tool] = lines.filter((line) => typeof line !== "string" || !REPEATED.some((start) => line.trimStart().startsWith(start)));
		}
	});
}
