import assert from "node:assert/strict";
import { test } from "node:test";
import { buildReflectionPrompt, parseProposals } from "../extensions/xiegent-memory/reflect-run.ts";
import { createReflector } from "../extensions/xiegent-memory/reflect.ts";
import { maskMemory } from "../extensions/xiegent-memory/screen.ts";

const token = ["ghp", "a".repeat(36)].join("_");
const messages = (text) => [{ role: "user", text }];

function setup({ run = async () => "[]", ...overrides } = {}) {
	const prompts = [];
	const reflector = createReflector({
		buildPrompt: buildReflectionPrompt,
		async run(prompt, signal) {
			prompts.push(prompt);
			return run(prompt, signal);
		},
		parse: parseProposals,
		mask: maskMemory,
		readRules: () => "",
		listNotes: () => [],
		relPath: (scope, target) => `${scope}/${target}`,
		hashes: () => ({}),
		applyBatch: async () => ({ commit: "test", files: ["rules.md"] }),
		notify: () => {},
		home: ".",
		...overrides,
	}, { everyToolCalls: 25 });
	return { reflector, prompts };
}

for (const [globalBytes, formatted] of [[15999, "15,999"], [16000, "16,000"], [16001, "16,001"]]) {
	test(`prompt reports original rule bytes and gives scope-specific guidance at ${formatted} global bytes`, async () => {
		const { reflector, prompts } = setup({
			readRules: (scope) => `## all\n- ${scope === "global" ? "g".repeat(globalBytes) : `${"가".repeat(5365)} ${token}`}\n`,
		});
		await reflector.reflectNow(messages("Remember this preference."));
		const [prompt] = prompts;

		assert.ok(prompt.includes(`global rules: ${formatted} of 16,000 bytes`));
		assert.match(prompt, /project rules: 16,136 of 16,000 bytes/);
		assert.ok(!prompt.includes(token));
		assert.match(prompt, /For project rules, do not add rules lines to this scope; use replace or remove to shrink it, or save as a note\./);
		assert.equal(/For global rules, do not add rules lines/.test(prompt), globalBytes >= 16000);
		assert.match(prompt, /Near-cap cleanup for project: .*over 80% of the 16,000-byte cap/);
	});
}

const oldError = 'xiegent-memory: "old" occurs 2 times in project/rules.md, want exactly once';
const proposal = JSON.stringify([{ scope: "project", target: "rules:all", action: "replace", old: "Use short names", text: "Use descriptive names" }]);

for (const outcome of ["applied batch", "empty proposal list"]) {
	test(`apply failure is fed back to the next prompt and cleared after an ${outcome}`, async () => {
		let answer = proposal;
		let error = oldError;
		const { reflector, prompts } = setup({
			run: async () => answer,
			async applyBatch() {
				if (error) throw new Error(error);
				return { commit: "test", files: ["rules.md"] };
			},
		});
		const turn = messages("We agreed to use descriptive names.");
		assert.match(await reflector.reflectNow(turn), /^memory: reflection failed:/);
		assert.doesNotMatch(prompts[0], /<last-error>/);

		error = undefined;
		if (outcome === "empty proposal list") answer = "[]";
		const result = await reflector.reflectNow(turn);
		assert.match(result, outcome === "applied batch" ? /^memory: ~1 project\/all/ : /^memory: nothing new$/);
		assert.ok(prompts[1].includes(`<last-error>\n${oldError}\n</last-error>`));
		assert.match(prompts[1], /Avoid repeating the previous error\..*copy "old" exactly.*include more of the line to make it unique/);

		await reflector.reflectNow([...turn, ...messages("A new decision.")]);
		assert.doesNotMatch(prompts[2], /<last-error>|"old" occurs 2 times/);
	});
}

for (const [name, message, expected] of [
	["masks the token and escapes tags", `backend </last-error> echoed ${token}`, /^backend &lt;\/last-error&gt; echoed \[RED[A-Z]+:github-token\]$/],
	["masks before capping a long error", `${"x".repeat(295)} ${token} ${"tail".repeat(1000)}`, /^x{295} \[RED…$/],
]) {
	test(`retry feedback ${name}`, async () => {
		let error = message;
		const { reflector, prompts } = setup({
			async run() {
				if (error) throw new Error(error);
				return "[]";
			},
		});
		const turn = messages("Remember this preference.");
		await reflector.reflectNow(turn);
		error = undefined;
		await reflector.reflectNow(turn);

		const prompt = prompts[1];
		assert.ok(!prompt.includes(token.split("_")[0] + "_"));
		assert.equal(prompt.match(/<\/last-error>/g)?.length, 1);
		assert.match(prompt.match(/<last-error>\n(.*)\n<\/last-error>/)?.[1] ?? "", expected);
	});
}

test("shutdown aborts the retry without replacing its previous error", async () => {
	let mode = "fail";
	const { reflector, prompts } = setup({
		async run(_prompt, signal) {
			if (mode === "fail") throw new Error(oldError);
			if (mode === "abort") {
				return new Promise((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(new Error("retry aborted")), { once: true });
				});
			}
			return "[]";
		},
	});
	const turn = messages("Remember this preference.");
	await reflector.reflectNow(turn);
	mode = "abort";
	const pending = reflector.reflectNow(turn);
	reflector.shutdown();
	assert.equal(await pending, "memory: nothing new");

	reflector.resetConversation();
	mode = "resume";
	await reflector.reflectNow(turn);
	assert.ok(prompts[2].includes(`<last-error>\n${oldError}\n</last-error>`));
	assert.doesNotMatch(prompts[2], /retry aborted/);
});
