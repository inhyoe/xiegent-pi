/**
 * 모델별 주의 문구 (model notes).
 *
 * config/model-prompts.md holds, per model id fragment, the failure patterns that model is seen to
 * repeat. Each pattern is backed by two or more independent sources (public reports or separate past
 * sessions on this machine), listed in
 * docs/model-prompts-evidence.md. On every before_agent_start the session's own block goes into the
 * `<model_notes>` system-prompt section. The xiegent-ux group registers it, and children load the same
 * package extensions, so it runs in the lead session and in child sessions alike. A child runs with
 * `--model` set to the model of the current attempt (xiegent-task/child-run.ts childSpawnArgs), so a
 * fallback model gets its own notes. It lives outside the xiegent-task factory on purpose: that factory
 * registers no before_agent_start handler in children, and tests rely on its handler order.
 *
 * File format: a `## <fragment> <label...>` heading starts a block. The first whitespace-separated
 * word is the fragment, matched case-insensitively against `provider/id`, and blocks are tried in
 * file order, so the first block that matches wins. The block body runs to the next `#` or `##`
 * heading. HTML comments are dropped, so source notes can sit next to each line without reaching the
 * model. A missing or unreadable file, or a model with no block, means no section (the notes are
 * guidance only, so failures never block a run).
 *
 * Off switch: XIEGENT_MODEL_NOTES=off. No pi runtime imports, so tests import this module directly.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isOff } from "../../shared/flags.ts";

/** Tag name of the system-prompt section (pi wraps `sections` entries in XML tags named by the key). */
export const MODEL_NOTES_SECTION = "model_notes";

/** The notes file shipped in this repo: <repo>/config/model-prompts.md. */
const DEFAULT_MODEL_PROMPTS_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "config", "model-prompts.md");

/** Characters kept per block body. The file is ours; the cap only bounds a bad edit (a test keeps real blocks under it). */
export const MAX_NOTE_CHARS = 2000;

/** Line placed above every block body, so the model knows what the list is and what to do with it. */
export const NOTES_INTRO =
	"Failure patterns seen for the model you run on, each in two or more independent reports or past sessions. Before you report, check your own work against each one:";

export interface ModelNote {
	/** Lowercase fragment matched against `provider/id`. */
	match: string;
	/** Block body, trimmed, comments removed. */
	text: string;
}

/** Parses the notes file into blocks in file order. Headings without a fragment and empty bodies are skipped. */
export function parseModelPrompts(src: string): ModelNote[] {
	const text = src.replace(/\r\n?/g, "\n").replace(/<!--[\s\S]*?-->/g, "");
	const notes: ModelNote[] = [];
	let cur: { match: string; lines: string[] } | undefined;
	const flush = () => {
		if (!cur) return;
		const body = cur.lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
		if (body) notes.push({ match: cur.match, text: body.length > MAX_NOTE_CHARS ? body.slice(0, MAX_NOTE_CHARS) : body });
		cur = undefined;
	};
	for (const line of text.split("\n")) {
		const h = /^## +(\S+)/.exec(line);
		if (h) {
			flush();
			cur = { match: h[1].toLowerCase(), lines: [] };
			continue;
		}
		if (/^#{1,2}(?: |$)/.test(line)) {
			flush();
			continue;
		}
		cur?.lines.push(line.trimEnd());
	}
	flush();
	return notes;
}

/** A newer model id -> the earlier id whose block it uses while the file has no block of its own (config/model-prompts.md). */
const NOTE_PREDECESSOR: ReadonlyArray<readonly [string, string]> = [
	["claude-opus-5-6", "claude-opus-5-5"],
	["claude-sonnet-5-6", "claude-sonnet-5-5"],
];

/**
 * The first block whose fragment occurs in `model` (`provider/id`, any case), or undefined. A model listed in
 * NOTE_PREDECESSOR (exact final id after the last `/`) with no matching block falls back to the block named exactly after
 * its predecessor.
 */
export function noteFor(notes: readonly ModelNote[], model: string | undefined): ModelNote | undefined {
	if (!model) return undefined;
	const id = model.toLowerCase();
	const own = notes.find((n) => id.includes(n.match));
	if (own) return own;
	const base = id.slice(id.lastIndexOf("/") + 1);
	const prev = NOTE_PREDECESSOR.find(([next]) => base === next)?.[1];
	return prev === undefined ? undefined : notes.find((n) => n.match === prev);
}

/** Section text for one block: the intro line, then the body. */
export function noteSection(note: ModelNote): string {
	return `${NOTES_INTRO}\n${note.text}`;
}

/** `provider/id` of a pi model object, or undefined when either part is missing. */
function modelKey(model: unknown): string | undefined {
	if (!model || typeof model !== "object") return undefined;
	const { provider, id } = model as { provider?: unknown; id?: unknown };
	return typeof provider === "string" && provider && typeof id === "string" && id ? `${provider}/${id}` : undefined;
}

interface PiLike {
	on(event: string, handler: (event: any, ctx: any) => unknown): unknown;
}

/**
 * Registers the before_agent_start handler that sets (or clears) the `<model_notes>` section for the
 * session's current model. The file is re-read only when its mtime or size changes, so the section
 * stays byte-identical across turns and the prompt cache holds.
 */
export function registerModelPrompts(pi: PiLike, opts: { file?: string; env?: NodeJS.ProcessEnv } = {}): void {
	if (isOff("XIEGENT_MODEL_NOTES", opts.env ?? process.env)) return;
	const file = opts.file ?? DEFAULT_MODEL_PROMPTS_FILE;
	let cache: { key: string; notes: ModelNote[] } | undefined;
	const load = (): ModelNote[] => {
		try {
			const st = fs.statSync(file);
			const key = `${st.mtimeMs}:${st.size}`;
			if (cache?.key !== key) cache = { key, notes: parseModelPrompts(fs.readFileSync(file, "utf8")) };
			return cache.notes;
		} catch {
			cache = undefined;
			return [];
		}
	};
	pi.on("before_agent_start", (event, ctx) => {
		try {
			const sections = event?.systemPromptOptions?.sections;
			if (!sections || typeof sections !== "object") return;
			const note = noteFor(load(), modelKey(ctx?.model));
			if (note) sections[MODEL_NOTES_SECTION] = noteSection(note);
			else delete sections[MODEL_NOTES_SECTION];
		} catch {
			/* guidance only: a failure here must never stop the run */
		}
	});
}

/** xiegent-ux group entry. */
export default function modelNotes(pi: PiLike): void {
	registerModelPrompts(pi);
}
