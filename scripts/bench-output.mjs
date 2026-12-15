// Compare CPU and setImmediate delay on fixed inputs. Run from repository root: node scripts/bench-output.mjs
import { setImmediate as tick } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import { emptyUsage } from "../extensions/xiegent-task/child-run.ts";
import { createTaskRegistry } from "../extensions/xiegent-task/task-registry.ts";
import { formatResults } from "../extensions/xiegent-task/web-search.ts";

const registry = createTaskRegistry({ send: () => {}, track: () => {} });
const state = { target: "agent:backend", label: "scan", status: "completed", usage: emptyUsage(), items: [] };
const { id } = registry.register({ state, controller: new AbortController(), done: Promise.resolve(), finish() {} });
const search = { results: Array.from({ length: 10 }, () => ({ title: "news", url: "https://example.org", snippet: "가".repeat(5100) })) };

for (const [name, output, run] of [
	["ascii", "x".repeat(153600), () => registry.output(id)],
	["korean", "가".repeat(51200), () => registry.output(id)],
	["search", "", () => formatResults(search, "abcdef")],
]) {
	state.output = output;
	run(); // warm up
	const samples = [];
	for (let i = 0; i < 5; i++) {
		await tick();
		const before = process.cpuUsage();
		const start = performance.now();
		const next = tick();
		const bytes = Buffer.byteLength(run());
		const cpu = process.cpuUsage(before);
		await next;
		samples.push({ cpu: (cpu.user + cpu.system) / 1000, delay: performance.now() - start, bytes });
	}
	const median = (k) => samples.map((s) => s[k]).sort((a, b) => a - b)[2].toFixed(3);
	console.log(name, "body+metadata", samples[0].bytes, "bytes; median CPU (ms)", median("cpu"), "immediate delay (ms)", median("delay"));
}
