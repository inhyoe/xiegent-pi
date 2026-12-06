#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const cfgPath = path.join(here, "shim-config.json");
const cfg = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : {};

const argv = process.argv.slice(2);
const envSnap = {
	CODEGRAPH_TELEMETRY: process.env.CODEGRAPH_TELEMETRY,
	DO_NOT_TRACK: process.env.DO_NOT_TRACK,
	CODEGRAPH_NO_DOWNLOAD: process.env.CODEGRAPH_NO_DOWNLOAD,
};

if (cfg.logFile) {
	fs.appendFileSync(cfg.logFile, JSON.stringify({ pid: process.pid, argv, env: envSnap }) + "\n");
}

if (argv[0] === "serve" && argv.includes("--mcp")) {
	let buf = "";
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk) => {
		buf += chunk;
		const lines = buf.split("\n");
		buf = lines.pop() ?? "";
		for (const line of lines) {
			if (!line.trim()) continue;
			let msg;
			try {
				msg = JSON.parse(line);
			} catch {
				continue;
			}
			if (msg && msg.method === "initialize") {
				process.stdout.write(
					JSON.stringify({
						jsonrpc: "2.0",
						id: msg.id,
						result: {
							protocolVersion: "2024-11-05",
							capabilities: {},
							serverInfo: { name: "fake-codegraph", version: "1.6.2" },
						},
					}) + "\n",
				);
			}
		}
	});
	process.stdin.on("end", () => process.exit(0));
} else if (argv[0] === "init") {
	if (argv.includes("-f") || argv.includes("--force") || argv.includes("--local-only")) {
		process.stderr.write("error: unsupported option\n");
		process.exit(2);
	}
	const root = argv[argv.length - 1];
	const mode = cfg.initMode ?? "success";

	if (mode === "fail-no-dir") {
		process.stderr.write("init failed before .codegraph\n");
		process.exit(1);
	} else if (mode === "locked-by-other") {
		fs.mkdirSync(path.join(root, ".codegraph"), { recursive: true });
		process.stderr.write("CodeGraph database is locked by another process (PID 1).\n");
		process.exit(1);
	} else if (mode === "hang-no-dir") {
		if (cfg.readyFile) fs.writeFileSync(cfg.readyFile, String(process.pid));
		setInterval(() => {}, 60_000);
	} else if (mode === "hang-with-dir-and-grandchild") {
		const cgDir = path.join(root, ".codegraph");
		fs.mkdirSync(cgDir, { recursive: true });
		fs.writeFileSync(path.join(cgDir, "codegraph.db"), "partial");
		const gcScript = path.join(here, "grandchild-hang.js");
		const gc = spawn(process.execPath, [gcScript, cfg.grandchildPidFile ?? "", cfg.readyFile ?? ""], {
			shell: false,
			stdio: "ignore",
		});
		if (cfg.shimPidFile) fs.writeFileSync(cfg.shimPidFile, String(process.pid));
		gc.on("exit", () => {});
		setInterval(() => {}, 60_000);
	} else {
		const cgDir = path.join(root, ".codegraph");
		fs.mkdirSync(cgDir, { recursive: true });
		fs.writeFileSync(path.join(cgDir, "codegraph.db"), "fake-db");
		fs.writeFileSync(path.join(cgDir, ".gitignore"), "*\n!.gitignore\n");
		process.exit(0);
	}
} else {
	process.stderr.write(`unexpected argv: ${JSON.stringify(argv)}\n`);
	process.exit(1);
}
