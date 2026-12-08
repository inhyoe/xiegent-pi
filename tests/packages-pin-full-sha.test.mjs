// A git package pinned in config/packages.json must use the full 40-character commit SHA.
// pi installs a pinned git package again on every install.sh run (the documented update path) with
// `git fetch origin <ref>`, and GitHub serves only full SHAs that way: a short pin such as @2aae6fe
// fails with "couldn't find remote ref" on the second run although the first clone succeeds.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function gitPins() {
	const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "config", "packages.json"), "utf8"));
	const pins = [];
	for (const entry of manifest.packages) {
		const source = typeof entry === "string" ? entry : entry.source;
		if (typeof source !== "string" || !source.startsWith("git:")) continue;
		const at = source.lastIndexOf("@");
		if (at > source.indexOf(":")) pins.push({ source, ref: source.slice(at + 1) });
	}
	return pins;
}

test("config/packages.json pins every git package to a full 40-character commit SHA", () => {
	const pins = gitPins();
	assert.ok(pins.length > 0, "at least one git package is pinned (pi-stereo-view)");
	for (const { source, ref } of pins) {
		assert.match(ref, /^[0-9a-f]{40}$/, `${source}: a short or symbolic ref cannot be fetched again on update`);
	}
});
