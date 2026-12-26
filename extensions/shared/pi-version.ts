/** The version of the pi this process runs, for behaviour that changed between versions. No pi imports: tests load it alone. */
import * as fs from "node:fs";
import * as path from "node:path";

/** `[major, minor, patch]` of the package `script` (pi's cli.js) belongs to; undefined for anything else, as a compiled binary. A pre-release counts as its release. */
export function piVersionOf(script: string | undefined): [number, number, number] | undefined {
	if (!script) return undefined;
	try {
		const cli = fs.realpathSync(script);
		if (path.basename(cli) !== "cli.js") return undefined;
		const dir = path.dirname(cli);
		const dist = path.basename(dir) === "bundle" ? path.dirname(dir) : dir;
		if (path.basename(dist) !== "dist") return undefined;
		const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(dist), "package.json"), "utf8"));
		if (pkg?.name !== "@earendil-works/pi-coding-agent" || typeof pkg.version !== "string") return undefined;
		const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:[-+]|$)/.exec(pkg.version);
		return version === null ? undefined : [Number(version[1]), Number(version[2]), Number(version[3])];
	} catch {
		return undefined;
	}
}

/** True when `script` is a pi older than `than`. A version that cannot be read counts as current. */
export function isPiOlder(script: string | undefined, than: readonly [number, number, number]): boolean {
	const version = piVersionOf(script);
	if (version === undefined) return false;
	const at = version.findIndex((n, i) => n !== than[i]);
	return at !== -1 && version[at] < than[at];
}
