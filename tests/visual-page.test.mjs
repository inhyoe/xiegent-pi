import { test } from "node:test";
import assert from "node:assert/strict";
import {
	DEFAULT_HEIGHT,
	DEFAULT_WIDTHS,
	MAX_HEIGHT,
	MAX_HTML_CHARS,
	MAX_WIDTH,
	MIN_HEIGHT,
	MIN_WIDTH,
	PATH_BROWSERS,
	PREVIEW_MIN_WINDOW_WIDTH,
	PREFERRED_COLOR_SCHEME,
	THEME_VARS,
	WSL_BROWSERS,
	buildPreviewWrapper,
	clampInt,
	colorSchemeFlag,
	darwinBrowsers,
	findA11yIssues,
	findNetworkRefs,
	formatShotLine,
	mapWithConcurrency,
	networkRefusal,
	pickBrowser,
	preparePage,
	pageFileName,
	previewWindowWidth,
	resolvePreviewSize,
	truncationRefusal,
	win32Browsers,
} from "../extensions/xiegent-ux/visual/page.ts";
import xiegentVisual, { fileUrlForPath, needsWslPathMapping, openCommandFor, shotPathsFor } from "../extensions/xiegent-ux/visual/index.ts";
import registerSkilldraft from "../extensions/xiegent-memory/skilldraft/index.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { tmpDir } from "./tmp.mjs";

function count(hay, needle) {
	return hay.split(needle).length - 1;
}

test("findNetworkRefs finds each kind once with its URL", () => {
	const html = [
		'<script src="https://cdn.example.com/app.js"></script>',
		'<link rel="stylesheet" href="https://cdn.example.com/style.css">',
		'<img src="https://cdn.example.com/img.png">',
		'<video src="https://cdn.example.com/v.mp4"></video>',
		'<iframe src="https://cdn.example.com/frame.html"></iframe>',
		'<div style="background:url(\'https://cdn.example.com/bg.png\')"></div>',
		'<style>@import url("https://cdn.example.com/import.css");</style>',
		'<script>fetch("https://api.example.com/data")</script>',
	].join("\n");
	const refs = findNetworkRefs(html);
	assert.deepEqual(
		refs.map((r) => r.kind),
		["script", "stylesheet", "image", "media", "frame", "css-url", "css-import", "fetch"],
	);
	assert.deepEqual(
		refs.map((r) => r.url),
		[
			"https://cdn.example.com/app.js",
			"https://cdn.example.com/style.css",
			"https://cdn.example.com/img.png",
			"https://cdn.example.com/v.mp4",
			"https://cdn.example.com/frame.html",
			"https://cdn.example.com/bg.png",
			"https://cdn.example.com/import.css",
			"https://api.example.com/data",
		],
	);
});

test("findNetworkRefs detects rel, tag, css and js variants", () => {
	const html = [
		'<link rel="preload" href="https://cdn.example.com/pre.css">',
		'<link rel="icon" href="https://cdn.example.com/icon.png">',
		'<link rel="modulepreload" href="https://cdn.example.com/mod.js">',
		'<image href="https://cdn.example.com/a.svg"></image>',
		'<source src="https://cdn.example.com/s.mp4">',
		'<embed src="https://cdn.example.com/e.swf">',
		'<object data="https://cdn.example.com/o.html"></object>',
		'<style>@import "https://cdn.example.com/plain.css";</style>',
		'<script>new EventSource("https://cdn.example.com/es")</script>',
		'<script>new WebSocket("https://cdn.example.com/ws")</script>',
		'<script>xhr.open("GET", "https://cdn.example.com/xhr")</script>',
	].join("\n");
	const refs = findNetworkRefs(html);
	const kinds = refs.map((r) => r.kind);
	assert.ok(kinds.includes("stylesheet"));
	assert.ok(kinds.includes("image"));
	assert.ok(kinds.includes("media"));
	assert.ok(kinds.includes("frame"));
	assert.ok(kinds.includes("css-import"));
	assert.ok(kinds.includes("fetch"));
	assert.equal(
		refs.filter((r) => r.kind === "stylesheet").length,
		3,
	);
	assert.ok(refs.some((r) => r.url === "https://cdn.example.com/es" && r.kind === "fetch"));
	assert.ok(refs.some((r) => r.url === "https://cdn.example.com/ws" && r.kind === "fetch"));
	assert.ok(refs.some((r) => r.url === "https://cdn.example.com/xhr" && r.kind === "fetch"));
});

test("findNetworkRefs ignores links and data: URIs", () => {
	const html = [
		'<a href="https://example.com/page">link</a>',
		'<img src="data:image/png;base64,AAA">',
		'<script src="data:text/javascript,alert(1)"></script>',
		'<div style="background:url(data:image/png;base64,AAA)"></div>',
		'<script>fetch("data:text/plain,hi")</script>',
	].join("\n");
	assert.deepEqual(findNetworkRefs(html), []);
});

test("findNetworkRefs flags protocol-relative URLs case-insensitively", () => {
	const refs = findNetworkRefs(
		'<script src="//cdn.example.com/app.js"></script><SCRIPT SRC="HTTPS://cdn.example.com/up.js"></SCRIPT>',
	);
	assert.equal(refs.length, 2);
	assert.equal(refs[0].kind, "script");
	assert.equal(refs[0].url, "//cdn.example.com/app.js");
	assert.equal(refs[1].url, "HTTPS://cdn.example.com/up.js");
});

test("preparePage inserts charset, CSP and theme exactly once", () => {
	const out = preparePage("<html><head><title>t</title></head><body>hi</body></html>");
	assert.ok(out.includes('<meta charset="utf-8">'));
	assert.ok(out.includes('http-equiv="Content-Security-Policy"'));
	assert.ok(out.includes('id="xiegent-theme"'));
	assert.equal(count(out, '<meta charset="utf-8">'), 1);
	assert.equal(count(out, "Content-Security-Policy"), 1);
	assert.equal(count(out, "xiegent-theme"), 1);
	assert.ok(out.includes("--background"));
	assert.equal(MAX_HTML_CHARS, 512_000);
});

test("preparePage applied twice keeps one theme style and charset; the CSP is always added", () => {
	const once = preparePage("<html><head></head><body>hi</body></html>");
	const twice = preparePage(once);
	assert.equal(count(twice, "xiegent-theme"), 1);
	assert.ok(count(twice, "Content-Security-Policy") >= 1);
	assert.equal(count(twice, '<meta charset="utf-8">'), 1);
	const a = preparePage("<p>hi</p>", "dark");
	const b = preparePage(a, "dark");
	assert.equal(count(b, "xiegent-theme"), 1);
	assert.ok(count(b, "Content-Security-Policy") >= 1);
});

test("the page cannot switch the CSP off, and the CSP comes before every element", () => {
	// A page that fakes the theme style id and hides its URL in an entity: the regex misses it, the CSP must not.
	const evil = '<style id="xiegent-theme"></style><img src="&#104;ttps://example.com/pixel">';
	assert.deepEqual(findNetworkRefs(evil), []);
	const out = preparePage(evil);
	assert.ok(out.includes("Content-Security-Policy"));
	assert.ok(out.indexOf("Content-Security-Policy") < out.indexOf("<img"));
	const doc = preparePage('<!doctype html><img src="x.png"><html><head></head><body></body></html>');
	assert.ok(doc.startsWith('<!doctype html><meta http-equiv="Content-Security-Policy"'));
	assert.ok(preparePage('\n  <!DOCTYPE html><p>x</p>').startsWith('\n  <!DOCTYPE html><meta http-equiv="Content-Security-Policy"'));
});

test("a doctype that does not open the document cannot move the CSP into a comment", () => {
	for (const evil of [
		'<!-- <!doctype html> --><style id="xiegent-theme"></style><img src="&#104;ttps://example.com/pixel">',
		'<!--><img src="&#104;ttps://example.com/a"><!--x--><!doctype html><p>x</p>', // "<!-->" is an empty comment in a browser
	]) {
		const out = preparePage(evil);
		assert.ok(out.startsWith('<meta http-equiv="Content-Security-Policy"'), out.slice(0, 80));
	}
});

test("preparePage placement after head, after html, and at fragment start", () => {
	const withHead = preparePage("<html><head><title>t</title></head><body>hi</body></html>");
	assert.ok(withHead.indexOf('<meta charset="utf-8">') > withHead.indexOf("<head>"));
	assert.ok(withHead.indexOf('<meta charset="utf-8">') < withHead.indexOf("<title>"));
	const htmlOnly = preparePage('<html lang="en"><body>hi</body></html>');
	assert.ok(htmlOnly.indexOf('<meta charset="utf-8">') > htmlOnly.indexOf("<html"));
	assert.ok(htmlOnly.indexOf('<meta charset="utf-8">') < htmlOnly.indexOf("<body>"));
	const frag = preparePage("<p>hi</p>");
	assert.ok(frag.startsWith('<meta http-equiv="Content-Security-Policy"')); // the CSP is always first
	assert.ok(frag.indexOf('<meta charset="utf-8">') < frag.indexOf("<p>"));
});

test("preparePage sets and replaces data-theme", () => {
	const fragDark = preparePage("<p>hi</p>", "dark");
	assert.ok(fragDark.includes('<html data-theme="dark">'));
	const light = preparePage("<html><head></head><body></body></html>", "light");
	assert.ok(light.includes('data-theme="light"'));
	const replaced = preparePage('<html data-theme="light"><head></head></html>', "dark");
	assert.ok(replaced.includes('data-theme="dark"'));
	assert.ok(!replaced.includes('data-theme="light"'));
	const noTheme = preparePage("<p>hi</p>");
	assert.ok(!noTheme.includes('data-theme="'));
});

test("THEME_VARS both themes have the same 20 keys", () => {
	const expected = [
		"--background",
		"--foreground",
		"--muted",
		"--muted-foreground",
		"--card",
		"--border",
		"--primary",
		"--accent",
		"--destructive",
		"--warning",
		"--success",
		"--chart-1",
		"--chart-2",
		"--chart-3",
		"--chart-4",
		"--chart-5",
		"--chart-6",
		"--font-sans",
		"--font-mono",
		"--radius",
	].sort();
	assert.deepEqual(Object.keys(THEME_VARS.dark).sort(), expected);
	assert.deepEqual(Object.keys(THEME_VARS.light).sort(), expected);
	for (const theme of ["dark", "light"]) {
		assert.ok(THEME_VARS[theme]["--font-sans"].includes("Malgun Gothic"));
		assert.ok(THEME_VARS[theme]["--font-sans"].includes("Apple SD Gothic Neo"));
		assert.ok(THEME_VARS[theme]["--font-sans"].includes("Noto Sans KR"));
	}
});

test("pageFileName slug rules and 60-char cap", () => {
	const name = pageFileName("Sales / Q3: 매출", 0);
	assert.ok(name.endsWith("-0.html"));
	assert.ok(!name.includes("/") && !name.includes(":"));
	assert.ok(name.length > "-0.html".length);
	assert.equal(pageFileName("a  b   c", 1), "a-b-c-1.html");
	assert.equal(pageFileName("///:::", 0), "page-0.html");
	assert.equal(pageFileName("", 0), "page-0.html");
	const long = pageFileName("a".repeat(100), 0);
	assert.ok(long.startsWith(`${"a".repeat(60)}-`));
	assert.equal(pageFileName("x", 35), "x-z.html");
	assert.equal(pageFileName("a\x00b:c", 10), `abc-${(10).toString(36)}.html`);
});

test("previewWindowWidth pads narrow views to the browser minimum", () => {
	assert.equal(PREVIEW_MIN_WINDOW_WIDTH, 520);
	assert.equal(previewWindowWidth(390), 520);
	assert.equal(previewWindowWidth(320), 520);
	assert.equal(previewWindowWidth(519), 520);
	assert.equal(previewWindowWidth(520), 520);
	assert.equal(previewWindowWidth(800), 800);
	assert.equal(previewWindowWidth(1600), 1600);
});

test("colorSchemeFlag forces light and dark via blink preferredColorScheme", () => {
	// Verified against Edge/Chrome: 1 means light, 0 means dark.
	assert.equal(PREFERRED_COLOR_SCHEME.light, "1");
	assert.equal(PREFERRED_COLOR_SCHEME.dark, "0");
	assert.equal(colorSchemeFlag("light"), "--blink-settings=preferredColorScheme=1");
	assert.equal(colorSchemeFlag("dark"), "--blink-settings=preferredColorScheme=0");
	assert.notEqual(colorSchemeFlag("light"), colorSchemeFlag("dark"));
});

test("buildPreviewWrapper frames the page at exactly the requested width", () => {
	const url = "file:///\\\\wsl.localhost\\Ubuntu-24.04\\tmp\\x.html";
	const out = buildPreviewWrapper(url, 390, 900);
	assert.ok(out.startsWith("<!doctype html>"));
	assert.ok(out.includes('<iframe src="' + url + '">'));
	assert.ok(out.includes("width:390px"));
	assert.ok(out.includes("height:900px"));
	assert.ok(out.includes("border:0"));
	// No CSP on the wrapper itself: default-src 'none' would block the file: frame.
	assert.ok(!out.includes("Content-Security-Policy"));
});

test("buildPreviewWrapper escapes the frame URL for the attribute", () => {
	const out = buildPreviewWrapper('file:///x.html?a=1&b="2"<x>', 390, 300);
	assert.ok(out.includes('src="file:///x.html?a=1&amp;b=&quot;2&quot;&lt;x&gt;"'));
	assert.ok(!out.includes('"2"<x>'));
});

test("viewport constants keep their bounds", () => {
	assert.deepEqual(DEFAULT_WIDTHS, [800, 390]);
	assert.equal(DEFAULT_HEIGHT, 900);
	assert.equal(MIN_WIDTH, 320);
	assert.equal(MAX_WIDTH, 1600);
	assert.equal(MIN_HEIGHT, 200);
	assert.equal(MAX_HEIGHT, 3000);
});

test("clampInt rounds and falls back on non-numbers", () => {
	assert.equal(clampInt(100, 320, 1600, 800), 320);
	assert.equal(clampInt(5000, 320, 1600, 800), 1600);
	assert.equal(clampInt(390.4, 320, 1600, 800), 390);
	assert.equal(clampInt("oops", 320, 1600, 800), 800);
	assert.equal(clampInt(undefined, 200, 3000, 900), 900);
	assert.equal(clampInt(NaN, 200, 3000, 900), 900);
});

test("resolvePreviewSize defaults, clamps, and keeps duplicates", () => {
	assert.deepEqual(resolvePreviewSize(undefined, undefined), { widths: [800, 390], height: 900 });
	assert.deepEqual(resolvePreviewSize([], undefined), { widths: [800, 390], height: 900 });
	assert.deepEqual(resolvePreviewSize([100, 5000], 50), { widths: [320, 1600], height: 200 });
	assert.deepEqual(resolvePreviewSize([800, 800], 4000), { widths: [800, 800], height: 3000 });
	assert.deepEqual(resolvePreviewSize(["x", null], "y"), { widths: [800, 320], height: 900 });
	assert.deepEqual(resolvePreviewSize("nope", undefined), { widths: [800, 390], height: 900 });
});

test("networkRefusal text for one ref", () => {
	const out = networkRefusal([{ kind: "script", url: "https://cdn.example.com/app.js" }]);
	assert.equal(out.isError, true);
	assert.equal(
		out.content[0].text,
		"Refusing to render a page that loads network resources. Inline every script, style, font, image, and fetch as data: URIs:\n- script https://cdn.example.com/app.js",
	);
	assert.deepEqual(out.details, { networkRefs: ["script https://cdn.example.com/app.js"] });
});

test("networkRefusal text for several refs", () => {
	const out = networkRefusal([
		{ kind: "script", url: "https://cdn.example.com/app.js" },
		{ kind: "image", url: "https://cdn.example.com/img.png" },
	]);
	assert.equal(out.isError, true);
	assert.equal(
		out.content[0].text,
		"Refusing to render a page that loads network resources. Inline every script, style, font, image, and fetch as data: URIs:\n- script https://cdn.example.com/app.js\n- image https://cdn.example.com/img.png",
	);
	assert.deepEqual(out.details, {
		networkRefs: ["script https://cdn.example.com/app.js", "image https://cdn.example.com/img.png"],
	});
});

test("pickBrowser keeps the lookup order and constant lists", () => {
	assert.deepEqual(PATH_BROWSERS, ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "microsoft-edge"]);
	assert.deepEqual(WSL_BROWSERS, [
		"/mnt/c/Program Files/Google/Chrome/Application/chrome.exe",
		"/mnt/c/Program Files (x86)/Google/Chrome/Application/chrome.exe",
		"/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
		"/mnt/c/Program Files/Microsoft/Edge/Application/msedge.exe",
	]);
	const none = { env: undefined, isWsl: false, onPath: () => undefined, exists: () => false };
	assert.equal(pickBrowser(none), undefined);
	// env wins over everything
	assert.equal(
		pickBrowser({ env: "/custom/browser", isWsl: false, onPath: () => "/usr/bin/chromium", exists: () => true }),
		"/custom/browser",
	);
	// PATH names resolve in list order
	const order = [];
	const got = pickBrowser({
		env: undefined,
		isWsl: false,
		onPath: (name) => {
			order.push(name);
			return name === "google-chrome" ? "/usr/bin/google-chrome" : undefined;
		},
		exists: () => true,
	});
	assert.equal(got, "/usr/bin/google-chrome");
	assert.deepEqual(order, ["chromium", "chromium-browser", "google-chrome"]);
	// WSL list only when isWsl
	const wslOff = pickBrowser({ env: undefined, isWsl: false, onPath: () => undefined, exists: () => true });
	assert.equal(wslOff, undefined);
	const seen = [];
	const wslOn = pickBrowser({
		env: undefined,
		isWsl: true,
		onPath: () => undefined,
		exists: (p) => {
			seen.push(p);
			return p === WSL_BROWSERS[1];
		},
	});
	assert.equal(wslOn, WSL_BROWSERS[1]);
	assert.deepEqual(seen, [WSL_BROWSERS[0], WSL_BROWSERS[1]]);
});

test("R6-S1 pickBrowser returns win32 Edge path when only it exists", () => {
	const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
	const got = pickBrowser({
		env: undefined,
		isWsl: false,
		onPath: () => undefined,
		exists: (p) => p === edge,
		installed: win32Browsers({}),
	});
	assert.equal(got, edge);
});

test("R6-S2 pickBrowser win32 order: Chrome over Edge, PATH over win32, absent installed is undefined", () => {
	const chrome = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
	// Chrome and Edge both exist -> Chrome
	assert.equal(
		pickBrowser({ env: undefined, isWsl: false, onPath: () => undefined, exists: () => true, installed: win32Browsers({}) }),
		chrome,
	);
	// PATH wins over win32 list
	assert.equal(
		pickBrowser({
			env: undefined,
			isWsl: false,
			onPath: (name) => (name === "chromium" ? "/usr/bin/chromium" : undefined),
			exists: () => true,
			installed: win32Browsers({}),
		}),
		"/usr/bin/chromium",
	);
	// installed absent -> undefined as before
	assert.equal(pickBrowser({ env: undefined, isWsl: false, onPath: () => undefined, exists: () => true }), undefined);
});

const NO_SCRIPT_BROWSER = process.platform === "win32" ? "a script cannot stand in for the browser here" : false;

/** What html_preview answers with a script as the browser. `body` has `png`, the path to write, and `whole`, a picture. */
async function previewWith(body) {
	const browser = path.join(tmpDir("xg-visual-browser-"), "browser.mjs");
	fs.writeFileSync(
		browser,
		`#!${process.execPath}
import { spawn } from "node:child_process";
import fs from "node:fs";
const png = process.argv.find((a) => a.startsWith("--screenshot=")).slice("--screenshot=".length);
const whole = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
${body}
`,
		{ mode: 0o755 },
	);
	const before = process.env.XIEGENT_BROWSER;
	process.env.XIEGENT_BROWSER = browser;
	try {
		const tools = {};
		xiegentVisual({ registerTool: (t) => (tools[t.name] = t) });
		return await tools.html_preview.execute("c", { html: "<!doctype html><html><body>x</body></html>", widths: [800] });
	} finally {
		if (before === undefined) delete process.env.XIEGENT_BROWSER;
		else process.env.XIEGENT_BROWSER = before;
	}
}

test("html_preview does not wait for a browser that hangs after its screenshot is written, and leaves none of its processes behind", { skip: NO_SCRIPT_BROWSER }, async () => {
	const pids = path.join(tmpDir("xg-visual-pids-"), "pids");
	const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
	const t0 = performance.now();
	const res = await previewWith(`const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
fs.appendFileSync(${JSON.stringify(pids)}, process.pid + "\\n" + helper.pid + "\\n");
fs.writeFileSync(png, whole.subarray(0, 40));
// One of the two ends by itself as soon as its picture is written, before the tool looks for it; its helper stays.
setTimeout(() => {
	fs.writeFileSync(png, whole);
	if (png.includes("-light-")) process.exit(0);
}, 300);
setInterval(() => {}, 1000);`);
	assert.equal(res.isError, false, res.content[0].text);
	assert.equal(res.content.filter((c) => c.type === "image").length, 2, "dark and light");
	assert.ok(res.content[1].data.length > 80, "the whole picture, not the first bytes");
	assert.ok(performance.now() - t0 < 20_000, "not the 30 s limit");
	const all = fs.readFileSync(pids, "utf8").trim().split("\n").map(Number);
	assert.equal(all.length, 4, "two browsers and a helper each");
	for (const pid of all) {
		for (const end = performance.now() + 5000; alive(pid) && performance.now() < end; ) await new Promise((r) => setTimeout(r, 20));
		assert.equal(alive(pid), false, "the browser and its helper are gone");
	}
});

test("html_preview reports a browser that ends in the middle of its picture, and does not return the cut picture", { skip: NO_SCRIPT_BROWSER }, async () => {
	const res = await previewWith("fs.writeFileSync(png, whole.subarray(0, 40));");
	assert.equal(res.isError, true);
	assert.deepEqual(res.content.map((c) => c.type), ["text"]);
	assert.match(res.content[0].text, /without writing a whole screenshot/);
});

test("darwinBrowsers names the program in each app, and Chrome in /Applications wins", () => {
	const list = darwinBrowsers("/Users/u");
	assert.equal(list[0], "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
	assert.ok(list.includes("/Users/u/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"));
	const none = { env: undefined, isWsl: false, onPath: () => undefined, installed: list };
	assert.equal(pickBrowser({ ...none, exists: () => true }), list[0]);
	assert.equal(pickBrowser({ ...none, exists: (p) => p.includes("Brave") }), "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser");
	assert.equal(pickBrowser({ ...none, exists: () => false }), undefined);
	assert.equal(pickBrowser({ ...none, onPath: (name) => (name === "chromium" ? "/opt/homebrew/bin/chromium" : undefined), exists: () => true }), "/opt/homebrew/bin/chromium");
});

test("R6-S3 win32Browsers uses env roots, ProgramFiles(x86) key, and defaults", () => {
	const custom = win32Browsers({ ProgramFiles: "D:\\PF", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" });
	assert.equal(custom[0], "D:\\PF\\Google\\Chrome\\Application\\chrome.exe");
	assert.equal(custom[2], "C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe");
	assert.equal(custom.length, 5);
	// ProgramFiles(x86) is read with exactly that key name
	const x86 = win32Browsers({ "ProgramFiles(x86)": "E:\\PF86" });
	assert.equal(x86[1], "E:\\PF86\\Google\\Chrome\\Application\\chrome.exe");
	assert.equal(x86[2], "E:\\PF86\\Microsoft\\Edge\\Application\\msedge.exe");
	// {} -> 4 entries (LOCALAPPDATA skipped) with defaults
	const defaults = win32Browsers({});
	assert.equal(defaults.length, 4);
	assert.deepEqual(defaults, [
		"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
		"C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
		"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
		"C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
	]);
});

test("formatShotLine matches the tool output", () => {
	assert.equal(
		formatShotLine({ view: { theme: "dark", width: 390 }, png: "/tmp/a.png", ok: true, data: "AAA" }, 900),
		"dark 390x900: /tmp/a.png (screenshot is 520 px wide; the page occupies the left 390 px)",
	);
	assert.equal(
		formatShotLine({ view: { theme: "light", width: 800 }, png: "/tmp/b.png", ok: true, data: "AAA" }, 900),
		"light 800x900: /tmp/b.png",
	);
	assert.equal(
		formatShotLine({ view: { theme: "dark", width: 800 }, png: "/tmp/c.png", ok: false, error: "boom" }, 900),
		"dark 800x900: FAILED: boom",
	);
	assert.equal(
		formatShotLine({ view: { theme: "light", width: 800 }, png: "/tmp/d.png", ok: false }, 900),
		"light 800x900: FAILED: unknown error",
	);
});

const has = (r, p) => r.some((x) => x.startsWith(p));
const CLEAN = '<html lang="en"><head><title>t</title></head><body><h1>a</h1><h2>b</h2><img src="x.png" alt="x"><label for="i">n</label><input id="i"></body></html>';

test("a11y: missing lang", () => {
	assert.ok(has(findA11yIssues("<html><head><title>t</title></head><body></body></html>"), "missing-lang"));
});

test("a11y: img alt", () => {
	assert.ok(has(findA11yIssues('<html lang="en"><body><img src="x.png"></body></html>'), "img-missing-alt"));
	assert.ok(!has(findA11yIssues('<html lang="en"><body><img src="x.png" alt=""></body></html>'), "img-missing-alt"));
});

test("a11y: heading skip", () => {
	assert.ok(has(findA11yIssues('<html lang="en"><body><h1>a</h1><h3>b</h3></body></html>'), "heading-skip"));
	assert.ok(!has(findA11yIssues('<html lang="en"><body><h1>a</h1><h2>b</h2></body></html>'), "heading-skip"));
});

test("a11y: input label", () => {
	assert.ok(has(findA11yIssues('<html lang="en"><body><input></body></html>'), "input-missing-label"));
	assert.ok(!has(findA11yIssues('<html lang="en"><body><input aria-label="n"></body></html>'), "input-missing-label"));
});

test("preparePage adds one viewport meta and no 14px font-size", () => {
	const once = preparePage("<html><head></head><body>hi</body></html>");
	const twice = preparePage(once);
	assert.equal((twice.match(/<meta[^>]*name=["']viewport["']/g) || []).length, 1);
	assert.ok(!twice.includes("font-size:14px"));
});

test("a11y: wrapping label counts as input label", () => {
	assert.deepEqual(findA11yIssues('<html lang="en"><head><title>t</title></head><body><label>Name<input></label></body></html>'), []);
	assert.ok(has(findA11yIssues('<html lang="en"><body><label>Name</label><input></body></html>'), "input-missing-label"));
	assert.ok(has(findA11yIssues('<html lang="en"><body><input></body></html>'), "input-missing-label"));
});

test("a11y: clean document has no issues", () => {
	assert.deepEqual(findA11yIssues(CLEAN), []);
});

test("mapWithConcurrency keeps order", async () => {
	const out = await mapWithConcurrency([30, 20, 10, 0], 2, async (ms, i) => {
		await new Promise((r) => setTimeout(r, ms));
		return i;
	});
	assert.deepEqual(out, [0, 1, 2, 3]);
});

test("mapWithConcurrency caps concurrency", async () => {
	let active = 0;
	let max = 0;
	const out = await mapWithConcurrency([1, 2, 3, 4, 5], 2, async (n) => {
		active += 1;
		max = Math.max(max, active);
		await new Promise((r) => setTimeout(r, 5));
		active -= 1;
		return n * 2;
	});
	assert.deepEqual(out, [2, 4, 6, 8, 10]);
	assert.ok(max <= 2, `max concurrency ${max}`);
});

test("mapWithConcurrency empty", async () => {
	assert.deepEqual(await mapWithConcurrency([], 2, async (n) => n), []);
});

test("native win32 shot paths use pathToFileURL and never call wslpath", () => {
	const calls = [];
	const toWinPath = (p) => {
		calls.push(p);
		return "SHOULD-NOT-BE-USED";
	};
	const env = { platform: "win32", isWsl: false, browser: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" };
	const htmlPath = "C:\\Users\\u\\.xiegent\\pages\\preview\\a b-dark.html";
	const pngPath = "C:\\Users\\u\\.xiegent\\pages\\preview\\a-dark-800.png";
	assert.equal(needsWslPathMapping(env), false);
	// Changed behavior: mapping is WSL-only, so a stray .exe suffix off WSL never maps.
	assert.equal(needsWslPathMapping({ platform: "win32", isWsl: true, browser: "C:\\chrome.exe" }), false);
	assert.equal(needsWslPathMapping({ platform: "darwin", isWsl: false, browser: "chrome.exe" }), false);
	const out = shotPathsFor(env, htmlPath, pngPath, toWinPath);
	assert.deepEqual(calls, []);
	assert.equal(out.url, "file:///C:/Users/u/.xiegent/pages/preview/a%20b-dark.html");
	assert.equal(out.png, pngPath);
	assert.equal(fileUrlForPath(env, htmlPath, toWinPath), out.url);
	assert.deepEqual(calls, []);
});

test("native win32 open command is explorer.exe with the raw path as the single arg", () => {
	const calls = [];
	const filePath = "C:\\Users\\u\\My Pages\\a & b.html";
	const out = openCommandFor({
		platform: "win32",
		isWsl: false,
		filePath,
		toWinPath: (p) => {
			calls.push(p);
			return p;
		},
	});
	assert.deepEqual(out, { cmd: "explorer.exe", args: [filePath] });
	assert.deepEqual(calls, []);
});

// Regression guard (unchanged behavior): expected to pass before and after the native-win32 fix.
test("WSL with a Windows .exe browser still maps paths with wslpath", () => {
	const calls = [];
	const toWinPath = (p) => {
		calls.push(p);
		return "C:\\win" + p.replaceAll("/", "\\");
	};
	const env = { platform: "linux", isWsl: true, browser: "/mnt/c/Program Files/Google/Chrome/Application/chrome.exe" };
	assert.equal(needsWslPathMapping(env), true);
	const out = shotPathsFor(env, "/home/u/a.html", "/home/u/a.png", toWinPath);
	assert.equal(out.url, "file:///C:\\win\\home\\u\\a.html");
	assert.equal(out.png, "C:\\win\\home\\u\\a.png");
	assert.deepEqual(calls, ["/home/u/a.html", "/home/u/a.png"]);
	assert.deepEqual(openCommandFor({ platform: "linux", isWsl: true, filePath: "/home/u/a.html", toWinPath }), {
		cmd: "explorer.exe",
		args: ["C:\\win\\home\\u\\a.html"],
	});
	// WSL with a Linux browser never maps (unchanged).
	assert.equal(needsWslPathMapping({ platform: "linux", isWsl: true, browser: "/usr/bin/chromium" }), false);
});

// Regression guard (unchanged behavior): expected to pass before and after the native-win32 fix.
test("darwin opens with open, linux non-WSL with xdg-open, and POSIX shot paths are unchanged", () => {
	const boom = () => {
		throw new Error("wslpath must not be called");
	};
	assert.deepEqual(openCommandFor({ platform: "darwin", isWsl: false, filePath: "/tmp/a b.html", toWinPath: boom }), {
		cmd: "open",
		args: ["/tmp/a b.html"],
	});
	assert.deepEqual(openCommandFor({ platform: "linux", isWsl: false, filePath: "/tmp/a.html", toWinPath: boom }), {
		cmd: "xdg-open",
		args: ["/tmp/a.html"],
	});
	assert.deepEqual(shotPathsFor({ platform: "linux", isWsl: false, browser: "/usr/bin/chromium" }, "/tmp/a.html", "/tmp/a.png", boom), {
		url: "file:///tmp/a.html",
		png: "/tmp/a.png",
	});
	assert.deepEqual(shotPathsFor({ platform: "darwin", isWsl: false, browser: "/usr/bin/chromium" }, "/tmp/a.html", "/tmp/a.png", boom), {
		url: "file:///tmp/a.html",
		png: "/tmp/a.png",
	});
});

test("truncationRefusal passes whole pages and fragments", () => {
	const whole = '<!doctype html><html><body><img src="data:image/png;base64,AAAA"><script>var s="</html>";</script></body></HTML>\n<!-- end -->  ';
	assert.equal(truncationRefusal(whole), undefined);
	assert.equal(truncationRefusal('<div><img src="data:image/png;base64,AAAA"></div>'), undefined);
});

test("truncationRefusal rejects an unclosed data: attribute", () => {
	const out = truncationRefusal('<html><body><img src="data:image/png;base64,AAAA');
	assert.equal(out.isError, true);
	assert.match(out.content[0].text, /never closed/);
	assert.match(out.content[0].text, /Regenerate the page shorter/);
	assert.ok(truncationRefusal("<div><img src='data:image/png;base64,AAAA"));
});

test("truncationRefusal rejects <html> without </html>", () => {
	const out = truncationRefusal("<html><body><p>hi</p>");
	assert.equal(out.isError, true);
	assert.match(out.content[0].text, /<\/html> is missing/);
	assert.match(out.content[0].text, /Regenerate the page shorter/);
});

test("truncationRefusal judges the markup, not text inside a closed script or comment", () => {
	assert.equal(truncationRefusal('<div id="o"></div><script>o.textContent = "<html> tag missing";</script>'), undefined);
	assert.equal(truncationRefusal("<!-- an <html> page --><p>hi</p>"), undefined);
	assert.match(truncationRefusal("<!-- x --!><html><body><!-- y -->").content[0].text, /<\/html> is missing/);
	assert.match(truncationRefusal('<html><body><script>var s = "</html>";</script><p>hi</p>').content[0].text, /<\/html> is missing/);
	assert.match(truncationRefusal("<html><body><script>draw(1, 2").content[0].text, /<\/html> is missing/);
});

test("truncationRefusal stays fast on many blocks that never close", () => {
	const started = performance.now();
	truncationRefusal("<!-- <script <style ".repeat(25_000));
	assert.ok(performance.now() - started < 2_000);
});

function filesUnder(dir) {
	if (!fs.existsSync(dir)) return [];
	return fs.readdirSync(dir, { recursive: true }).map(String);
}

for (const toolName of ["show_html_page", "html_preview"]) {
	for (const [label, html, reason] of [
		['unclosed src="data:', '<html><body><img src="data:image/png;base64,AAAA', /never closed/],
		["unclosed src='data:", "<div><img src='data:image/png;base64,AAAA", /never closed/],
		["<html> without </html>", "<html><body><p>hi</p>", /<\/html> is missing/],
	]) {
		test(`${toolName} refuses truncated HTML (${label}) and writes nothing`, async () => {
			const tools = new Map();
			xiegentVisual({ registerTool: (t) => tools.set(t.name, t) });
			const pages = path.join(os.homedir(), ".xiegent", "pages");
			const before = filesUnder(pages);
			const out = await tools.get(toolName).execute("id", { html, title: "t" }, undefined, undefined, {});
			assert.equal(out.isError, true);
			assert.match(out.content[0].text, reason);
			assert.match(out.content[0].text, /Regenerate the page shorter/);
			assert.deepEqual(filesUnder(pages), before);
		});
	}
}

test("rarely used page and skill-draft tools are deferred until tool_search loads them", (t) => {
	// Exercise the default lead registration even when a child runs this test.
	for (const key of ["PI_TASK_DEPTH", "XIEGENT_SKILLDRAFT"]) {
		const saved = process.env[key];
		if (saved === undefined) continue;
		t.after(() => { process.env[key] = saved; });
		delete process.env[key];
	}
	const tools = new Map();
	xiegentVisual({ registerTool: (t) => tools.set(t.name, t) });
	registerSkilldraft({ on() {}, registerTool: (t) => tools.set(t.name, t), registerCommand() {} });
	for (const name of ["show_html_page", "html_preview", "skill_draft"]) assert.equal(tools.get(name)?.exposure, "deferred", name);
});

test("truncationRefusal stays fast on a 400KB data: image", () => {
	const big = '<html><img src="data:image/png;base64,' + "A".repeat(400_000);
	const t = Date.now();
	assert.ok(truncationRefusal(big));
	assert.equal(truncationRefusal(big + '"></html>'), undefined);
	assert.ok(Date.now() - t < 500);
});
