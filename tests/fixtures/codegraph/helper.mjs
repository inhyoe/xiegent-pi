import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SHIM_TEMPLATE = fileURLToPath(new URL("./fake-npm-shim.js", import.meta.url));
const GRANDCHILD_TEMPLATE = fileURLToPath(new URL("./grandchild-hang.js", import.meta.url));

/**
 * Builds a fake global npm `codegraph` installation inside `binDir`:
 * - `<binDir>/node_modules/@colbymchenry/codegraph/package.json` (`bin.codegraph = "npm-shim.js"`)
 * - `<binDir>/node_modules/@colbymchenry/codegraph/npm-shim.js` (executable copy of `fake-npm-shim.js`)
 * - `<binDir>/node_modules/@colbymchenry/codegraph/shim-config.json`
 * - `<binDir>/codegraph.cmd` (for `win32`)
 * - `<binDir>/codegraph` (POSIX executable symlink to `npm-shim.js` when `process.platform !== "win32"`, or copy on win32 when testing POSIX probe)
 */
export function setupFakeCodegraphBin(binDir, config = {}) {
	const pkgDir = path.join(binDir, "node_modules", "@colbymchenry", "codegraph");
	fs.mkdirSync(pkgDir, { recursive: true });
	fs.writeFileSync(
		path.join(pkgDir, "package.json"),
		JSON.stringify({ name: "@colbymchenry/codegraph", version: "1.6.2", type: "module", bin: { codegraph: "npm-shim.js" } }),
	);
	const shimPath = path.join(pkgDir, "npm-shim.js");
	fs.copyFileSync(SHIM_TEMPLATE, shimPath);
	fs.copyFileSync(GRANDCHILD_TEMPLATE, path.join(pkgDir, "grandchild-hang.js"));
	try {
		fs.chmodSync(shimPath, 0o755);
	} catch {
		/* ignore on filesystems without POSIX mode bits */
	}
	fs.writeFileSync(path.join(pkgDir, "shim-config.json"), JSON.stringify(config));
	fs.writeFileSync(
		path.join(binDir, "codegraph.cmd"),
		`@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\node_modules\\@colbymchenry\\codegraph\\npm-shim.js" %*\r\n`,
	);
	const posixLink = path.join(binDir, "codegraph");
	try {
		fs.unlinkSync(posixLink);
	} catch {
		/* ignore */
	}
	try {
		fs.symlinkSync(shimPath, posixLink, "file");
	} catch {
		fs.copyFileSync(shimPath, posixLink);
	}
	return {
		binDir,
		pkgDir,
		shimPath: fs.realpathSync.native(shimPath),
		posixLink,
		updateConfig(nextConfig) {
			fs.writeFileSync(path.join(pkgDir, "shim-config.json"), JSON.stringify(nextConfig));
		},
	};
}

export function isPidAlive(pid) {
	if (!pid || !Number.isFinite(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

export function killPidQuiet(pid) {
	if (!pid || !Number.isFinite(pid) || pid <= 0) return;
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		/* already gone */
	}
}
