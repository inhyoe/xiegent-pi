import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));

const BASH_GUARD_ALTERNATIVE =
	" For read-only data analysis, use read/grep/find, or ctx_execute (language javascript) when available, instead of a bash script.";

const { bashWriteViolation } = await import(
	pathToFileURL(path.join(HERE, "..", "extensions", "xiegent-guard", "reads", "bash-guard.ts")).href
);

test("bash-guard's heredoc-into-node block names the read-only alternative", () => {
	const reason = bashWriteViolation("node <<EOF\nfs.writeFileSync('lib/a.ts','x')\nEOF");
	assert.equal(typeof reason, "string", "the heredoc write must be blocked");
	assert.ok(reason.includes("Do not modify source files through bash ("), reason);
	assert.ok(reason.includes("Use the edit tool"), reason);
	assert.ok(reason.endsWith(BASH_GUARD_ALTERNATIVE), `reason must end with the alternative: ${reason}`);
});
