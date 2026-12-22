export interface RankDoc {
	id: string;
	text: string;
}

export interface RankHit {
	id: string;
	score: number;
}

/** bm25.ts: lowercase words for non-CJK text; overlapping 2-character pieces for CJK runs. */
export type Tokenize = (text: string) => string[];
/** bm25.ts: the k best documents with score > 0, best first, ties by id ascending. */
export type Rank = (docs: RankDoc[], query: string, k: number) => RankHit[];

const K1 = 1.2;
const B = 0.75;

const wordRe = /[\p{L}\p{N}_]/u;

function isCjk(ch: string): boolean {
	const cp: number = ch.codePointAt(0) ?? 0;
	return (
		(cp >= 0x1100 && cp <= 0x11ff) ||
		(cp >= 0x3040 && cp <= 0x30ff) ||
		(cp >= 0x3130 && cp <= 0x318f) ||
		(cp >= 0x3400 && cp <= 0x4dbf) ||
		(cp >= 0x4e00 && cp <= 0x9fff) ||
		(cp >= 0xac00 && cp <= 0xd7a3)
	);
}

export const tokenize: Tokenize = (text) => {
	const out: string[] = [];
	let run: string[] = [];
	let mode: number = 0; // 0: none, 1: CJK, 2: other word
	const flush = (): void => {
		if (mode === 2 && run.length > 0) out.push(run.join(""));
		else if (mode === 1) {
			if (run.length === 1) out.push(run[0]);
			else for (let i = 0; i + 1 < run.length; i++) out.push(run[i] + run[i + 1]);
		}
		run = [];
		mode = 0;
	};
	for (const ch of text.toLowerCase()) {
		if (isCjk(ch)) {
			if (mode !== 1) flush();
			mode = 1;
			run.push(ch);
		} else if (wordRe.test(ch)) {
			if (mode !== 2) flush();
			mode = 2;
			run.push(ch);
		} else {
			flush();
		}
	}
	flush();
	return out;
};

/** One document's statistics, for the text it was computed from. */
interface DocStats {
	text: string;
	len: number;
	tf: Map<string, number>;
}

/**
 * Statistics by document object, used only while its text is unchanged. recall keeps one object per note
 * id and replaces it when the note changes, so a changed note re-tokenizes one document, not the store.
 */
const statsByDoc = new WeakMap<RankDoc, DocStats>();

function docStats(doc: RankDoc): DocStats {
	const hit = statsByDoc.get(doc);
	if (hit && hit.text === doc.text) return hit;
	const toks = tokenize(doc.text);
	const tf = new Map<string, number>();
	for (const w of toks) tf.set(w, (tf.get(w) ?? 0) + 1);
	const stats: DocStats = { text: doc.text, len: toks.length, tf };
	statsByDoc.set(doc, stats);
	return stats;
}

/** Per-corpus statistics: everything rank needs that does not depend on the query. */
interface Prepared {
	stats: DocStats[];
	avg: number;
	df: Map<string, number>;
}

/**
 * Statistics by docs array. recall passes the same array while the notes are unchanged and ranks on
 * every edit, write and bash call. A hit is used only when every document's statistics are still the
 * same, so an array changed in place is recomputed.
 */
const preparedByDocs = new WeakMap<readonly RankDoc[], Prepared>();

function preparedHit(docs: readonly RankDoc[], stats: DocStats[]): Prepared | undefined {
	const hit = preparedByDocs.get(docs);
	return hit && hit.stats.length === stats.length && hit.stats.every((s, i) => s === stats[i]) ? hit : undefined;
}

function keep(docs: readonly RankDoc[], stats: DocStats[], df: Map<string, number>): Prepared {
	const avg: number = stats.reduce((a, s) => a + s.len, 0) / stats.length || 1;
	const prepared: Prepared = { stats, avg, df };
	preparedByDocs.set(docs, prepared);
	return prepared;
}

function countTerms(df: Map<string, number>, stats: DocStats): void {
	for (const w of stats.tf.keys()) df.set(w, (df.get(w) ?? 0) + 1);
}

function prepare(docs: readonly RankDoc[]): Prepared {
	const stats = docs.map(docStats);
	const hit = preparedHit(docs, stats);
	if (hit) return hit;
	const df = new Map<string, number>();
	for (const s of stats) countTerms(df, s);
	return keep(docs, stats, df);
}

/** The BM25 score of one document for the query's distinct terms. */
function scoreOf({ tf, len }: DocStats, { stats, avg, df }: Prepared, qterms: readonly string[]): number {
	const n: number = stats.length;
	let s: number = 0;
	for (const q of qterms) {
		const f: number = tf.get(q) ?? 0;
		if (f === 0) continue;
		const d: number = df.get(q) ?? 0;
		const idf: number = Math.log(1 + (n - d + 0.5) / (d + 0.5));
		s += (idf * f * (K1 + 1)) / (f + K1 * (1 - B + (B * len) / avg));
	}
	return s;
}

/** The k best of the documents that matched at all; a tie is ordered by id. */
function best(ids: readonly string[], scores: readonly number[], k: number): RankHit[] {
	const hits: RankHit[] = [];
	for (let i = 0; i < ids.length; i++) if (scores[i] > 0) hits.push({ id: ids[i], score: scores[i] });
	hits.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	return hits.slice(0, k);
}

export const rank: Rank = (docs, query, k) => {
	if (docs.length === 0 || k <= 0) return [];
	const qterms: string[] = [...new Set(tokenize(query))];
	if (qterms.length === 0) return [];
	const prepared = prepare(docs);
	return best(docs.map((d) => d.id), prepared.stats.map((s) => scoreOf(s, prepared, qterms)), k);
};

/** Longest stretch rankInSlices works before it lets the event loop run. */
const SLICE_MS = 10;

async function eachInSlices<T>(items: readonly T[], work: (item: T) => void): Promise<void> {
	let start = performance.now();
	for (const item of items) {
		work(item);
		if (performance.now() - start < SLICE_MS) continue;
		await new Promise<void>((resolve) => setImmediate(resolve));
		start = performance.now();
	}
}

/**
 * rank, a slice at a time between event-loop turns: tokenizing a cold store (3.3 MB) takes about 300 ms, a recount
 * after one changed note about 40 ms and scoring a long query about 70 ms, which must not stall the session while the
 * model streams. The hits are those of the texts as they were read here; one that changes during a pause is ranked
 * by its new text the next time.
 */
export async function rankInSlices(docs: RankDoc[], query: string, k: number): Promise<RankHit[]> {
	if (docs.length === 0 || k <= 0) return [];
	const qterms: string[] = [...new Set(tokenize(query))];
	if (qterms.length === 0) return [];
	const ids = docs.map((d) => d.id);
	const stats: DocStats[] = [];
	await eachInSlices([...docs], (doc) => stats.push(docStats(doc)));
	let prepared = preparedHit(docs, stats);
	if (!prepared) {
		const df = new Map<string, number>();
		await eachInSlices(stats, (s) => countTerms(df, s));
		prepared = keep(docs, stats, df);
	}
	const known = prepared;
	const scores: number[] = [];
	await eachInSlices(stats, (s) => scores.push(scoreOf(s, known, qterms)));
	return best(ids, scores, k);
}
