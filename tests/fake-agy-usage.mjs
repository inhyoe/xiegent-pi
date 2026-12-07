// Fake agy `/usage` answers for tests (balanced spec 2026-12-06, Requirement 5). Every agy candidate checks /usage before
// it runs, with an environment built from an empty map, so a fake reads its answer from a file path baked into its code.

/** A structured `/usage` answer: [5h, weekly] remaining fractions per group. */
export const usageJson = (gemini = [0.9, 0.9], claude = [0.9, 0.9]) =>
	JSON.stringify({
		command: {
			data: {
				groups: [
					{ name: "Gemini Models", buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: gemini[1], reset_time: "2026-12-13T00:00:00Z" }, { id: "gemini-5h", window: "5h", remaining_fraction: gemini[0], reset_time: "2026-12-06T05:00:00Z" }] },
					{ name: "Claude and GPT models", buckets: [{ id: "3p-weekly", window: "weekly", remaining_fraction: claude[1], reset_time: "2026-12-13T00:00:00Z" }, { id: "3p-5h", window: "5h", remaining_fraction: claude[0], reset_time: "2026-12-06T05:00:00Z" }] },
				],
			},
		},
	});

/**
 * The first statement of a fake agy script: a `/usage` call prints the contents of `usageFile` (all groups full when the
 * file is missing) and does nothing else. The rest of the fake goes inside the opened `else {`; close it with USAGE_END.
 */
export const usageStart = (usageFile) =>
	`const __usage = process.argv.includes("/usage");\nif (__usage) { const __fs = await import("node:fs"); const __f = ${JSON.stringify(usageFile)}; process.stdout.write(__fs.existsSync(__f) ? __fs.readFileSync(__f, "utf8") : ${JSON.stringify(usageJson())}); } else {`;
export const USAGE_END = "}";
