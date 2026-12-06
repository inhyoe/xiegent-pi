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

/** Per-corpus statistics: everything rank needs that does not depend on the query. */
interface Prepared {
	texts: string[];
	lens: number[];
	avg: number;
	df: Map<string, number>;
	tfs: Map<string, number>[];
}

/**
 * Statistics by docs array. recall passes the same array while the notes are unchanged and ranks on
 * every edit, write and bash call, so tokenizing every note each time was most of rank's work.
 * A hit is used only when every text is still the same, so an array changed in place is recomputed.
 */
const preparedByDocs = new WeakMap<readonly RankDoc[], Prepared>();

function prepare(docs: readonly RankDoc[]): Prepared {
	const hit = preparedByDocs.get(docs);
	if (hit && hit.texts.length === docs.length && hit.texts.every((t, i) => t === docs[i].text)) return hit;
	const toks: string[][] = docs.map((d) => tokenize(d.text));
	const lens: number[] = toks.map((t) => t.length);
	const avg: number = lens.reduce((a, b) => a + b, 0) / lens.length || 1;
	const df = new Map<string, number>();
	for (const t of toks) for (const w of new Set(t)) df.set(w, (df.get(w) ?? 0) + 1);
	const tfs = toks.map((t) => {
		const tf = new Map<string, number>();
		for (const w of t) tf.set(w, (tf.get(w) ?? 0) + 1);
		return tf;
	});
	const prepared: Prepared = { texts: docs.map((d) => d.text), lens, avg, df, tfs };
	preparedByDocs.set(docs, prepared);
	return prepared;
}

export const rank: Rank = (docs, query, k) => {
	if (docs.length === 0 || k <= 0) return [];
	const qterms: string[] = [...new Set(tokenize(query))];
	if (qterms.length === 0) return [];
	const { lens, avg, df, tfs } = prepare(docs);
	const n: number = docs.length;
	const hits: { id: string; score: number }[] = [];
	for (let i = 0; i < docs.length; i++) {
		const tf = tfs[i];
		let s: number = 0;
		for (const q of qterms) {
			const f: number = tf.get(q) ?? 0;
			if (f === 0) continue;
			const d: number = df.get(q) ?? 0;
			const idf: number = Math.log(1 + (n - d + 0.5) / (d + 0.5));
			s += (idf * f * (K1 + 1)) / (f + K1 * (1 - B + (B * lens[i]) / avg));
		}
		if (s > 0) hits.push({ id: docs[i].id, score: s });
	}
	hits.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	return hits.slice(0, k);
};
