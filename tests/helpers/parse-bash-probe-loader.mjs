// Loader hooks for tests/bench-bash-parse.mjs (stage 0 of docs/specs/2026-11-22-bash-analysis-unify-design.md).
// Registered with node:module register(); nothing under extensions/ is changed.
//
// 1. extensions/shared/bash-parse.ts is served as a thin wrapper module: it re-exports everything from the
//    real module (loaded once under a query) and replaces only the `parseBash` export with a counting,
//    timing wrapper. Calls the real module makes to itself are not counted: only what consumers call is.
// 2. The two differential test files are loaded with `node:test` swapped for a stub, so importing them
//    runs no test, and with their private `buildCorpus` exported, so the bench reads the same corpus
//    those tests judge without editing them.
const PARSE_MODULE = "/extensions/shared/bash-parse.ts";
const ORIGINAL_QUERY = "xg-probe-original";
const CORPUS_FILES = ["/tests/gate-diff.test.mjs", "/tests/bash-guard-diff.test.mjs"];
const PROBE_KEY = "xiegent.bench.parse-bash-probe";

const noop = "() => {}";
const NODE_TEST_STUB = `data:text/javascript,${encodeURIComponent(
	[
		`const test = ${noop};`,
		`test.skip = ${noop}; test.only = ${noop}; test.todo = ${noop};`,
		"export { test, test as it, test as describe };",
		`export const before = ${noop}, after = ${noop}, beforeEach = ${noop}, afterEach = ${noop};`,
		"export default test;",
	].join("\n"),
)}`;

const basePath = (url) => (typeof url === "string" ? url.split("?")[0] : "");
const isCorpusFile = (url) => CORPUS_FILES.some((file) => basePath(url).endsWith(file));

export async function resolve(specifier, context, nextResolve) {
	if (specifier === "node:test" && isCorpusFile(context.parentURL)) return { url: NODE_TEST_STUB, shortCircuit: true };
	return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
	const base = basePath(url);
	if (base.endsWith(PARSE_MODULE) && !url.endsWith(`?${ORIGINAL_QUERY}`)) {
		const original = JSON.stringify(`${base}?${ORIGINAL_QUERY}`);
		const source = [
			`export * from ${original};`,
			`import { parseBash as original } from ${original};`,
			`const KEY = Symbol.for(${JSON.stringify(PROBE_KEY)});`,
			"export function parseBash(command) {",
			"\tconst probe = globalThis[KEY];",
			"\tif (!probe || probe.active !== true) return original(command);",
			"\tconst started = performance.now();",
			"\ttry {",
			"\t\treturn original(command);",
			"\t} finally {",
			"\t\tprobe.ms += performance.now() - started;",
			"\t\tprobe.calls += 1;",
			"\t\tif (typeof command === \"string\") probe.seen.set(command, (probe.seen.get(command) ?? 0) + 1);",
			"\t}",
			"}",
			"",
		].join("\n");
		return { format: "module", shortCircuit: true, source };
	}
	if (isCorpusFile(url)) {
		const loaded = await nextLoad(url, context);
		const text = typeof loaded.source === "string" ? loaded.source : Buffer.from(loaded.source).toString("utf8");
		return { ...loaded, source: `${text}\nexport { buildCorpus as __benchBuildCorpus };\n` };
	}
	return nextLoad(url, context);
}
