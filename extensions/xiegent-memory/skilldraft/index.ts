/**
 * Xiegent skilldraft: turn a repeated multi-step procedure into a skill DRAFT.
 *
 * - Lead only (`PI_TASK_DEPTH` 0); `XIEGENT_SKILLDRAFT=off` disables it.
 * - The `skill_draft` tool creates, patches, lists and shows drafts under
 *   ~/.xiegent/skill-drafts/<name>/SKILL.md. It never installs anything.
 * - `/skill-drafts approve <name>` re-lints, asks the user, then moves the draft into the
 *   user skills directory (docs/skills.md). `/skill-drafts discard <name>` asks, then deletes.
 *   Both refuse when no dialog UI is available, so the agent cannot approve on the user's behalf.
 * - Draft and skills roots are optional arguments, so tests use temp directories.
 * - Pure logic lives in draft.ts (no pi imports); this file only wires it to pi.
 */
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isOff } from "../../shared/flags.ts";
import { taskDepth } from "../../shared/task-env.ts";
import {
	createDraft,
	discardDraft,
	defaultDraftRoot,
	draftPath,
	installDraft,
	installPlan,
	lintDraft,
	listDrafts,
	patchDraft,
	readDraft,
	userSkillsRoot,
	type DraftFields,
	type InstallFs,
} from "./draft.ts";

export interface SkillDraftOptions {
	/** Draft root; defaults to ~/.xiegent/skill-drafts. */
	draftRoot?: string;
	/** Install target root; defaults to <agent dir>/skills. */
	skillsRoot?: string;
	/** Filesystem seams for the install move; tests inject failures. */
	installFs?: InstallFs;
}

const TOOL_DESCRIPTION = [
	"Save a reusable multi-step procedure as a skill DRAFT that only the user can install.",
	"Use it right after a retro, or after a task revealed a procedure worth repeating: write what to do, step by step, with the commands and checks that actually worked.",
	"A draft lives in ~/.xiegent/skill-drafts/<name>/SKILL.md and is not loaded by pi. The user installs it with /skill-drafts approve <name>; say so when you report a draft, and never claim it is installed.",
	"actions: create {name, description, body}; patch {name, old, new} replaces old in the body (old must occur exactly once, literal, no pattern expansion); list; show {name}.",
	"name: 2-40 lowercase letters, digits or hyphens. description: one line, 20-1024 characters, saying what the skill does and when to use it. body: markdown up to 20000 characters, no frontmatter of its own, no secrets.",
	"Rejected drafts come back with every reason listed; fix them and call create or patch again.",
].join("\n");

const formatProblems = (problems: string[]) => problems.map((p) => `- ${p}`).join("\n");

export default function xiegentSkilldraft(pi: ExtensionAPI, options: SkillDraftOptions = {}): void {
	if (taskDepth() !== 0) return;
	if (isOff("XIEGENT_SKILLDRAFT")) return;

	// Resolved per call: tests set the environment after the extension is registered.
	const draftRoot = () => options.draftRoot ?? defaultDraftRoot();
	const skillsRoot = () => options.skillsRoot ?? userSkillsRoot(getAgentDir());

	pi.registerTool<any, unknown>({
		name: "skill_draft",
		label: "Skill draft",
		// Deferred: 0 lead calls in 20 days (2026-12-01..20) against about 1,700 declared characters on
		// every request; tool_search finds and activates it after a retro.
		exposure: "deferred",
		description: TOOL_DESCRIPTION,
		parameters: Type.Object({
			action: Type.Union([Type.Literal("create"), Type.Literal("patch"), Type.Literal("list"), Type.Literal("show")]),
			name: Type.Optional(Type.String({ description: "Draft name (2-40 lowercase letters, digits or hyphens)." })),
			description: Type.Optional(Type.String({ description: "One-line routing description, 20-1024 characters. create only." })),
			body: Type.Optional(Type.String({ description: "Markdown instructions for the skill. create only." })),
			old: Type.Optional(Type.String({ description: "Text to replace in the body; must occur exactly once. patch only." })),
			new: Type.Optional(Type.String({ description: "Replacement text, used literally. patch only." })),
		}),

		async execute(_id, params) {
			const action = String(params.action ?? "");
			const name = String(params.name ?? "");
			const root = draftRoot();

			if (action === "list") {
				const drafts = listDrafts(root);
				const text = drafts.length
					? drafts.map((d) => `- ${d.name} — ${d.description}\n  ${d.path}`).join("\n")
					: "No skill drafts. Create one with skill_draft action=create.";
				return { content: [{ type: "text" as const, text }] };
			}

			if (action === "show") {
				const draft = readDraft(root, name);
				if (!draft) return refuse([`no draft named "${name}"`]);
				const problems = lintDraft(draft, root);
				const notes = problems.length ? `Lint problems:\n${formatProblems(problems)}` : "Lint: ok (installable)";
				return {
					content: [
						{
							type: "text" as const,
							text: `# ${draft.name}\n${draft.description}\n\n${draft.body}\n\n${notes}\nPath: ${draftPath(root, name)}`,
						},
					],
				};
			}

			if (action === "create") {
				const fields: DraftFields = { name, description: String(params.description ?? ""), body: String(params.body ?? "") };
				const res = createDraft(root, fields);
				if (!res.ok) return refuse(res.problems);
				return {
					content: [
						{
							type: "text" as const,
							text: `Draft saved: ${res.path}\nIt is NOT installed. Ask the user to run /skill-drafts approve ${name} to install it (or /skill-drafts discard ${name}).`,
						},
					],
				};
			}

			const res = patchDraft(root, name, String(params.old ?? ""), String(params.new ?? ""));
			if (!res.ok) return refuse(res.problems);
			return {
				content: [
					{ type: "text" as const, text: `Draft patched: ${res.path}\nStill a draft: the user installs it with /skill-drafts approve ${name}.` },
				],
			};
		},
	});

	pi.registerCommand("skill-drafts", {
		description: "List saved skill drafts, or approve/discard one: /skill-drafts approve <name> | discard <name>",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const [verb, name] = parts;
			const root = draftRoot();

			if (!verb) {
				const drafts = listDrafts(root);
				ctx.ui.notify(
					drafts.length
						? drafts.map((d) => `${d.name} — ${d.description}`).join("\n")
						: "No skill drafts. The agent saves one with the skill_draft tool.",
					"info",
				);
				return;
			}

			if (verb !== "approve" && verb !== "discard") {
				ctx.ui.notify(`skill-drafts: unknown subcommand "${verb}". Use /skill-drafts, approve <name>, or discard <name>.`, "warning");
				return;
			}
			if (!name) {
				ctx.ui.notify(`skill-drafts: ${verb} needs a draft name.`, "warning");
				return;
			}
			if (!ctx.hasUI) {
				ctx.ui.notify(`skill-drafts: ${verb} needs a dialog UI; it cannot be approved without the user.`, "warning");
				return;
			}

			const draft = readDraft(root, name);
			if (!draft) {
				ctx.ui.notify(`skill-drafts: no draft named "${name}".`, "warning");
				return;
			}

			if (verb === "discard") {
				const ok = await ctx.ui.confirm("Discard skill draft?", `Delete the draft "${name}" at ${draftPath(root, name)}? This cannot be undone.`);
				if (!ok) {
					ctx.ui.notify("skill-drafts: discard cancelled.", "info");
					return;
				}
				const res = discardDraft(root, name);
				ctx.ui.notify(res.ok ? `Deleted draft ${name}.` : `skill-drafts: ${res.problems.join("; ")}`, res.ok ? "info" : "warning");
				return;
			}

			const plan = installPlan(root, skillsRoot(), name);
			if (plan.problems.length > 0) {
				ctx.ui.notify(`skill-drafts: "${name}" cannot be installed:\n${formatProblems(plan.problems)}`, "warning");
				return;
			}
			const ok = await ctx.ui.confirm("Install skill?", `Install "${name}" from ${plan.from} to ${plan.to}?`);
			if (!ok) {
				ctx.ui.notify("skill-drafts: install cancelled; the draft is unchanged.", "info");
				return;
			}
			const res = installDraft(root, skillsRoot(), name, options.installFs);
			ctx.ui.notify(
				res.ok ? `Installed ${name} to ${res.to}. Run /reload to load it.` : `skill-drafts: ${res.problems.join("; ")}`,
				res.ok ? "info" : "warning",
			);
		},
	});
}

/** A tool result carrying every rejection reason, marked as an error so the model retries. */
function refuse(problems: string[]) {
	return {
		content: [{ type: "text" as const, text: `skill_draft rejected:\n${formatProblems(problems)}` }],
		isError: true,
	};
}
