/**
 * Xiegent visual: show finished self-contained HTML pages (charts, tables,
 * diagrams, dashboards) to the user, and screenshot them before showing.
 *
 * - `show_html_page` writes the page under ~/.xiegent/pages/ and opens it in
 *   the user's default browser.
 * - `html_preview` renders the page in a headless browser in dark and light
 *   at each width and returns the screenshots, so the agent can look first.
 *
 * Both tools refuse pages that load network resources: every script, style,
 * font, image, and fetch must be inlined as data: URIs. Registered at every
 * PI_TASK_DEPTH so task children can show their own results.
 */
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { killCheckTree } from "../../shared/kill-tree.ts";
import { MAX_HTML_CHARS, buildPreviewWrapper, colorSchemeFlag, darwinBrowsers, findA11yIssues, findNetworkRefs, formatShotLine, mapWithConcurrency, networkRefusal, pageFileName, pickBrowser, preparePage, previewWindowWidth, resolvePreviewSize, truncationRefusal, win32Browsers } from "./page.ts";
import type { Theme } from "./page.ts";

const SHOT_TIMEOUT_MS = 30_000;
const PREVIEW_STALE_MS = 24 * 3600 * 1000;

function pagesDir(): string {
	return path.join(os.homedir(), ".xiegent", "pages");
}

function previewDir(): string {
	return path.join(pagesDir(), "preview");
}

function isWsl(): boolean {
	if (process.platform !== "linux") return false;
	try {
		return fs.readFileSync("/proc/version", "utf8").toLowerCase().includes("microsoft");
	} catch {
		return false;
	}
}

function errText(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

/** Command that opens a file in the default browser for the given platform. Pure: wslpath is injected. */
export function openCommandFor(opts: {
	platform: string;
	isWsl: boolean;
	filePath: string;
	toWinPath: (p: string) => string;
}): { cmd: string; args: string[] } {
	if (opts.platform === "linux" && opts.isWsl) return { cmd: "explorer.exe", args: [opts.toWinPath(opts.filePath)] };
	// Native win32: explorer.exe with the raw path (no shell, so &, ^, % in paths stay literal).
	if (opts.platform === "win32") return { cmd: "explorer.exe", args: [opts.filePath] };
	if (opts.platform === "darwin") return { cmd: "open", args: [opts.filePath] };
	return { cmd: "xdg-open", args: [opts.filePath] };
}

/** Open a file in the default browser without waiting. Returns undefined on spawn, else the reason. */
function openInBrowser(filePath: string): string | undefined {
	try {
		const { cmd, args } = openCommandFor({
			platform: process.platform,
			isWsl: isWsl(),
			filePath,
			toWinPath: (p) => execFileSync("wslpath", ["-w", p], { encoding: "utf8" }).trim(),
		});
		// Detached, no shell, stdio ignored: never wait for the browser.
		// explorer.exe exits 1 even on success, so the exit code is ignored by design.
		const child = spawn(cmd, args, { detached: true, shell: false, stdio: "ignore" });
		child.on("error", () => {});
		child.unref();
		return undefined;
	} catch (e) {
		return errText(e);
	}
}

/** Best-effort delete of files older than 24 h in the preview dir. */
function cleanPreviewDir(dir: string): void {
	let entries: string[];
	try {
		entries = fs.readdirSync(dir);
	} catch {
		return;
	}
	const cutoff = Date.now() - PREVIEW_STALE_MS;
	for (const entry of entries) {
		const full = path.join(dir, entry);
		try {
			const st = fs.statSync(full);
			if (st.isFile() && st.mtimeMs < cutoff) fs.unlinkSync(full);
		} catch {
			// best effort
		}
	}
}

function findOneOnPath(name: string): string | undefined {
	const dirs = (process.env.PATH ?? "").split(path.delimiter);
	for (const dir of dirs) {
		if (!dir) continue;
		const full = path.join(dir, name);
		try {
			fs.accessSync(full, fs.constants.X_OK);
			return full;
		} catch {
			// not here
		}
	}
	return undefined;
}

function resolveBrowser(): string | undefined {
	return pickBrowser({
		env: process.env.XIEGENT_BROWSER,
		isWsl: isWsl(),
		onPath: findOneOnPath,
		exists: (p) => fs.existsSync(p),
		installed: process.platform === "win32" ? win32Browsers(process.env) : process.platform === "darwin" ? darwinBrowsers(os.homedir()) : undefined,
	});
}

function isWindowsBrowser(browser: string): boolean {
	return browser.toLowerCase().endsWith(".exe");
}

export interface BrowserPathEnv {
	platform: string;
	isWsl: boolean;
	browser: string;
}

/** wslpath translation applies ONLY under WSL driving a Windows .exe browser; native win32 paths are used as-is. */
export function needsWslPathMapping(env: BrowserPathEnv): boolean {
	return env.platform === "linux" && env.isWsl && isWindowsBrowser(env.browser);
}

/** file: URL for a page the browser will load. Pure: wslpath is injected as toWinPath. */
export function fileUrlForPath(env: BrowserPathEnv, filePath: string, toWinPath: (p: string) => string): string {
	if (needsWslPathMapping(env)) return `file:///${toWinPath(filePath)}`;
	if (env.platform === "win32") return pathToFileURL(filePath, { windows: true }).href;
	return `file://${filePath}`;
}

/** Page URL and --screenshot path for one capture. Pure: wslpath is injected as toWinPath. */
export function shotPathsFor(
	env: BrowserPathEnv,
	htmlPath: string,
	pngPath: string,
	toWinPath: (p: string) => string,
): { url: string; png: string } {
	return {
		url: fileUrlForPath(env, htmlPath, toWinPath),
		png: needsWslPathMapping(env) ? toWinPath(pngPath) : pngPath,
	};
}

let winTempTried = false;
let winTempCache: string | undefined;

/** Windows %TEMP% via cmd.exe, once per process; undefined when it cannot be read. */
function windowsTempDir(): string | undefined {
	if (winTempTried) return winTempCache;
	winTempTried = true;
	try {
		const out = execFileSync("cmd.exe", ["/c", "echo", "%TEMP%"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (out) winTempCache = out;
	} catch {
		// leave undefined
	}
	return winTempCache;
}

/** The last bytes of every whole PNG file: the end of its IEND chunk. */
const PNG_END = Buffer.from("49454e44ae426082", "hex");

/** The PNG file, or undefined while it is missing or not written to its end. */
function readWholePng(file: string): Buffer | undefined {
	try {
		const data = fs.readFileSync(file);
		return data.length > PNG_END.length && data.subarray(-PNG_END.length).equals(PNG_END) ? data : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Run the browser until it exits or, given `png`, until that file is whole, then end everything it started: Chrome on macOS hangs in
 * its shutdown for 11 s more and leaves about five helper processes behind for good, also when it exits by itself (2026-12-23).
 * Never rejects: spawn, timeout, and abort failures come back as error.
 */
function runBrowser(browser: string, args: string[], signal: AbortSignal | undefined, png?: string): Promise<{ error?: string }> {
	return new Promise((resolve) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let poll: ReturnType<typeof setInterval> | undefined;
		let child: ReturnType<typeof spawn> | undefined;
		const cleanup = () => {
			if (timer !== undefined) clearTimeout(timer);
			if (poll !== undefined) clearInterval(poll);
			signal?.removeEventListener("abort", onAbort);
		};
		const done = (error?: string) => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve({ error });
		};
		const stop = (error?: string): void => {
			if (child) void killCheckTree(child);
			done(error);
		};
		function onAbort(): void {
			stop("aborted");
		}
		try {
			// A process group of its own (not on Windows, where it would get a console window), so that killCheckTree reaches the helpers.
			child = spawn(browser, args, { shell: false, stdio: "ignore", detached: process.platform !== "win32" });
		} catch (e) {
			done(errText(e));
			return;
		}
		child.on("error", (e) => done(errText(e)));
		child.on("exit", () => stop());
		timer = setTimeout(() => stop("timed out after 30 s"), SHOT_TIMEOUT_MS);
		if (png !== undefined) poll = setInterval(() => { if (readWholePng(png)) stop(); }, 100);
		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/** Best-effort removal of a per-call browser profile (a Windows path is mapped back with wslpath -u). */
function removeProfile(profile: string, browser: string): void {
	try {
		const local = needsWslPathMapping({ platform: process.platform, isWsl: isWsl(), browser })
			? execFileSync("wslpath", ["-u", profile], { encoding: "utf8" }).trim()
			: profile;
		fs.rmSync(local, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
	} catch {
		/* left for the OS temp cleaner */
	}
}

interface ShotView {
	theme: Theme;
	width: number;
}

/** One headless screenshot. Success carries the PNG as base64; the PNG on disk is what the text cites. */
async function captureShot(
	browser: string,
	htmlPath: string,
	view: ShotView,
	pngPath: string,
	profilePath: string,
	height: number,
	signal: AbortSignal | undefined,
): Promise<{ ok: boolean; error?: string; data?: string }> {
	const env: BrowserPathEnv = { platform: process.platform, isWsl: isWsl(), browser };
	const toWinPath = (p: string): string => execFileSync("wslpath", ["-w", p], { encoding: "utf8" }).trim();
	let url: string;
	let png: string;
	try {
		({ url, png } = shotPathsFor(env, htmlPath, pngPath, toWinPath));
	} catch (e) {
		return { ok: false, error: `wslpath failed: ${errText(e)}` };
	}
	const profile = profilePath;
	// The browser clamps narrow windows (Edge: 496 px), so a 390 px request
	// would screenshot a wider layout cropped. Render through a wrapper whose
	// iframe lays out at exactly the requested width at the left instead.
	const windowWidth = previewWindowWidth(view.width);
	const wrapperPath = pngPath.replace(/\.png$/i, "-frame.html");
	try {
		fs.writeFileSync(wrapperPath, buildPreviewWrapper(url, view.width, height), "utf8");
	} catch (e) {
		return { ok: false, error: `could not write preview wrapper: ${errText(e)}` };
	}
	let shotUrl: string;
	try {
		shotUrl = fileUrlForPath(env, wrapperPath, toWinPath);
	} catch (e) {
		return { ok: false, error: `wslpath failed: ${errText(e)}` };
	}
	const run = await runBrowser(
		browser,
		[
			"--headless=new",
			"--disable-gpu",
			"--hide-scrollbars",
			"--no-first-run",
			"--no-default-browser-check",
			colorSchemeFlag(view.theme),
			`--user-data-dir=${profile}`,
			`--window-size=${windowWidth},${height}`,
			`--screenshot=${png}`,
			shotUrl,
		],
		signal,
		// The hang was seen on macOS only. For a Windows browser the tool waits for the exit; from WSL a kill would not even reach it.
		process.platform === "win32" || needsWslPathMapping(env) ? undefined : pngPath,
	);
	if (run.error) return { ok: false, error: run.error };
	// Chrome's stderr noise is not an error: success is a whole png. A browser that crashes while it writes leaves a cut one.
	const data = readWholePng(pngPath);
	return data ? { ok: true, data: data.toString("base64") } : { ok: false, error: "browser exited without writing a whole screenshot" };
}

export default function xiegentVisual(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "show_html_page",
		label: "Show HTML page",
		// Deferred: 5 lead calls in 20 days (2026-12-01..20) against about 1,500 declared characters on every
		// request for both page tools; tool_search finds and activates them when a page is needed.
		exposure: "deferred",
		description:
			"Shows a finished self-contained HTML page (chart, table, diagram, dashboard) to the user by opening it in their browser. The page must be fully self-contained with no network loads: inline every script, style, font, and image as data: URIs. Pages with remote references are refused. When unsure how it looks, render it with html_preview first.",
		parameters: Type.Object({
			html: Type.String({
				minLength: 1,
				maxLength: MAX_HTML_CHARS,
				description: "Complete HTML page source, fully self-contained (no remote scripts, styles, fonts, images, or fetches).",
			}),
			title: Type.String({ minLength: 1, maxLength: 200, description: "Page title, used for the saved file name." }),
		}),

		async execute(_id, params, _signal, _onUpdate, _ctx) {
			const html = String(params.html ?? "");
			const title = String(params.title ?? "");
			const refs = findNetworkRefs(html);
			if (refs.length > 0) return networkRefusal(refs);
			const cut = truncationRefusal(html);
			if (cut) return cut;
			const dir = pagesDir();
			fs.mkdirSync(dir, { recursive: true });
			const filePath = path.join(dir, pageFileName(title, Date.now()));
			fs.writeFileSync(filePath, preparePage(html), "utf8");
			const reason = openInBrowser(filePath);
			const text = reason === undefined ? `Opened ${filePath}` : `Wrote ${filePath}; could not open a browser: ${reason}`;
			return { content: [{ type: "text" as const, text }], details: { path: filePath, title } };
		},
	});

	pi.registerTool({
		name: "html_preview",
		label: "HTML preview",
		exposure: "deferred",
		description:
			"Renders an HTML page in a headless browser in dark and light themes at each width and returns the screenshots so you can look before showing it. Same self-containment rules as show_html_page: no network loads, inline everything as data: URIs.",
		parameters: Type.Object({
			html: Type.String({
				minLength: 1,
				maxLength: MAX_HTML_CHARS,
				description: "Complete HTML page source, fully self-contained (no remote scripts, styles, fonts, images, or fetches).",
			}),
			widths: Type.Optional(
				Type.Array(Type.Number(), { description: "Viewport widths in px, each clamped to 320..1600. Default [800, 390]." }),
			),
			height: Type.Optional(Type.Number({ description: "Viewport height in px, clamped to 200..3000. Default 900." })),
		}),

		async execute(_id, params, signal, _onUpdate, _ctx) {
			const html = String(params.html ?? "");
			const refs = findNetworkRefs(html);
			if (refs.length > 0) return networkRefusal(refs); // before anything touches the disk
			const cut = truncationRefusal(html);
			if (cut) return cut;
			const dir = previewDir();
			fs.mkdirSync(dir, { recursive: true });
			cleanPreviewDir(dir);
			const browser = resolveBrowser();
			if (!browser) {
				return {
					content: [
						{
							type: "text" as const,
							text: "No headless browser found. Install chromium, chrome, or edge, or set XIEGENT_BROWSER to the browser executable path.",
						},
					],
					details: { browser: null },
					isError: true as const,
				};
			}
			let profileBase: string;
			// Under WSL the Windows browser needs a Windows profile path (a
			// \\wsl.localhost profile is slow); everywhere else os.tmpdir() is native.
			if (needsWslPathMapping({ platform: process.platform, isWsl: isWsl(), browser })) {
				const temp = windowsTempDir();
				if (!temp) {
					return {
						content: [
							{
								type: "text" as const,
								text: "Could not determine the Windows temp directory (cmd.exe /c echo %TEMP% failed), so no Chrome profile path can be built.",
							},
						],
						details: { browser },
						isError: true as const,
					};
				}
				profileBase = `${temp}\\xiegent-chrome`;
			} else {
				profileBase = path.join(os.tmpdir(), "xiegent-chrome");
			}
			const { widths, height } = resolvePreviewSize(params.widths, params.height);
			// One id per call: concurrent previews (lead and child, or two children) never share files or a browser profile.
			const stamp = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
			const darkHtml = path.join(dir, `${stamp}-dark.html`);
			const lightHtml = path.join(dir, `${stamp}-light.html`);
			fs.writeFileSync(darkHtml, preparePage(html, "dark"), "utf8");
			fs.writeFileSync(lightHtml, preparePage(html, "light"), "utf8");
			const views: ShotView[] = [];
			for (const theme of ["dark", "light"] as const) {
				for (const width of widths) views.push({ theme, width });
			}
			const outcomes = await mapWithConcurrency(
				views,
				2,
				async (view, i) => {
					const src = view.theme === "dark" ? darkHtml : lightHtml;
					const png = path.join(dir, `${stamp}-${view.theme}-${view.width}.png`);
					// Each view gets its own profile so parallel instances never share one.
					const profile = `${profileBase}-${stamp}-${i}`;
					const shot = await captureShot(browser, src, view, png, profile, height, signal);
					removeProfile(profile, browser); // a profile is several MB; one per call would pile up
					return { view, png, ...shot };
				},
			);
			const lines: string[] = [];
			const a11y = findA11yIssues(html);
			if (a11y.length > 0) lines.push(`a11y: ${a11y.join(", ")}`);
			const images: { type: "image"; data: string; mimeType: string }[] = [];
			const shots: { theme: Theme; width: number; height: number; windowWidth: number; png: string; ok: boolean; error?: string }[] = [];
			for (const o of outcomes) {
				const windowWidth = previewWindowWidth(o.view.width);
				lines.push(formatShotLine(o, height));
				if (o.ok && o.data) {
					images.push({ type: "image", data: o.data, mimeType: "image/png" });
					shots.push({ theme: o.view.theme, width: o.view.width, height, windowWidth, png: o.png, ok: true });
				} else {
					shots.push({ theme: o.view.theme, width: o.view.width, height, windowWidth, png: o.png, ok: false, error: o.error ?? "unknown error" });
				}
			}
			return {
				content: [{ type: "text" as const, text: lines.join("\n") }, ...images],
				details: { darkHtml, lightHtml, shots },
				isError: outcomes.some((o) => o.ok && o.data) ? false : true,
			};
		},
	});
}
