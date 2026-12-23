import * as path from "node:path";

export const MAX_HTML_CHARS = 512_000;

export type Theme = "dark" | "light";

export interface NetworkRef {
  kind: "script" | "stylesheet" | "image" | "media" | "frame" | "css-url" | "css-import" | "fetch";
  url: string;
}

export const THEME_VARS: Record<Theme, Record<string, string>> = {
  dark: {
    "--background": "#0d1117",
    "--foreground": "#e6e9ef",
    "--muted": "#1b2130",
    "--muted-foreground": "#9aa4b5",
    "--card": "#141a26",
    "--border": "#2b3446",
    "--primary": "#7aa2ff",
    "--accent": "#26314a",
    "--destructive": "#ff7070",
    "--warning": "#f0b429",
    "--success": "#3ecf8e",
    "--chart-1": "#7aa2ff",
    "--chart-2": "#3ecf8e",
    "--chart-3": "#f0b429",
    "--chart-4": "#ff7070",
    "--chart-5": "#c792ea",
    "--chart-6": "#35c4dc",
    "--font-sans": 'system-ui, -apple-system, "Segoe UI", Roboto, "Malgun Gothic", "Apple SD Gothic Neo", "Noto Sans KR", sans-serif',
    "--font-mono": 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    "--radius": "8px",
  },
  light: {
    "--background": "#ffffff",
    "--foreground": "#171a21",
    "--muted": "#eef1f6",
    "--muted-foreground": "#5a6475",
    "--card": "#ffffff",
    "--border": "#dfe4ee",
    "--primary": "#2f5bda",
    "--accent": "#e7edfb",
    "--destructive": "#c93a3a",
    "--warning": "#8a5a00",
    "--success": "#178a4c",
    "--chart-1": "#2f5bda",
    "--chart-2": "#178a4c",
    "--chart-3": "#8a5a00",
    "--chart-4": "#c93a3a",
    "--chart-5": "#7c3aed",
    "--chart-6": "#0e7490",
    "--font-sans": 'system-ui, -apple-system, "Segoe UI", Roboto, "Malgun Gothic", "Apple SD Gothic Neo", "Noto Sans KR", sans-serif',
    "--font-mono": 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    "--radius": "8px",
  },
};

function varsCss(vars: Record<string, string>): string {
  let s = "";
  for (const k of Object.keys(vars)) {
    s += k + ":" + vars[k] + ";";
  }
  return s;
}

export function findNetworkRefs(html: string): NetworkRef[] {
  const out: Array<{ index: number; kind: NetworkRef["kind"]; url: string }> = [];
  const push = (index: number, kind: NetworkRef["kind"], raw: string): void => {
    const url = raw.trim().replace(/^['"]+|['"]+$/g, "").trim();
    if (!url) return;
    const low = url.toLowerCase();
    if (low.startsWith("http:") || low.startsWith("https:") || low.startsWith("//")) {
      out.push({ index, kind, url });
    }
  };
  let m: RegExpExecArray | null;
  const reScript = /<script\b[^>]*?\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  while ((m = reScript.exec(html)) !== null) {
    push(m.index, "script", m[1] ?? m[2] ?? m[3] ?? "");
  }
  const reLink = /<link\b[^>]*>/gi;
  while ((m = reLink.exec(html)) !== null) {
    const tag = m[0];
    const relM = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    if (!relM) continue;
    const rel = (relM[1] ?? relM[2] ?? relM[3] ?? "").toLowerCase();
    if (!(rel.includes("stylesheet") || rel.includes("icon") || rel.includes("preload"))) continue;
    const hrefM = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    if (!hrefM) continue;
    push(m.index, "stylesheet", hrefM[1] ?? hrefM[2] ?? hrefM[3] ?? "");
  }
  const reImgSrc = /<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  while ((m = reImgSrc.exec(html)) !== null) {
    push(m.index, "image", m[1] ?? m[2] ?? m[3] ?? "");
  }
  const reImgSrcset = /<img\b[^>]*?\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  while ((m = reImgSrcset.exec(html)) !== null) {
    const val = m[1] ?? m[2] ?? m[3] ?? "";
    const parts = val.split(",");
    for (const part of parts) {
      const t = part.trim();
      if (!t) continue;
      const first = t.split(/\s+/)[0] ?? "";
      if (first) push(m.index, "image", first);
    }
  }
  const reImage = /<image\b[^>]*?\b(?:xlink:href|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  while ((m = reImage.exec(html)) !== null) {
    push(m.index, "image", m[1] ?? m[2] ?? m[3] ?? "");
  }
  const reMedia = /<(video|audio|source|track)\b[^>]*?\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  while ((m = reMedia.exec(html)) !== null) {
    push(m.index, "media", m[2] ?? m[3] ?? m[4] ?? "");
  }
  const reFrameTag = /<(iframe|embed|object)\b[^>]*>/gi;
  while ((m = reFrameTag.exec(html)) !== null) {
    const tag = m[0];
    const reAttr = /\b(src|data)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
    let a: RegExpExecArray | null;
    while ((a = reAttr.exec(tag)) !== null) {
      push(m.index, "frame", a[2] ?? a[3] ?? a[4] ?? "");
    }
  }
  const importRanges: Array<{ start: number; end: number }> = [];
  const reImport = /@import\s+(?:url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)|(?:"([^"]*)"|'([^']*)'))/gi;
  while ((m = reImport.exec(html)) !== null) {
    importRanges.push({ start: m.index, end: m.index + m[0].length });
    push(m.index, "css-import", m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? "");
  }
  const reCssUrl = /url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)"']*))\s*\)/gi;
  while ((m = reCssUrl.exec(html)) !== null) {
    let inImport = false;
    for (const r of importRanges) {
      if (m.index >= r.start && m.index < r.end) {
        inImport = true;
        break;
      }
    }
    if (inImport) continue;
    push(m.index, "css-url", m[1] ?? m[2] ?? m[3] ?? "");
  }
  const reFetch = /\bfetch\s*\(\s*("([^"]*)"|'([^']*)')/g;
  while ((m = reFetch.exec(html)) !== null) {
    push(m.index, "fetch", m[2] ?? m[3] ?? "");
  }
  const reEventSource = /\bnew\s+EventSource\s*\(\s*("([^"]*)"|'([^']*)')/g;
  while ((m = reEventSource.exec(html)) !== null) {
    push(m.index, "fetch", m[2] ?? m[3] ?? "");
  }
  const reWebSocket = /\bnew\s+WebSocket\s*\(\s*("([^"]*)"|'([^']*)')/g;
  while ((m = reWebSocket.exec(html)) !== null) {
    push(m.index, "fetch", m[2] ?? m[3] ?? "");
  }
  const reXhr = /\.open\s*\(\s*("([^"]*)"|'([^']*)')\s*,\s*("([^"]*)"|'([^']*)')/g;
  while ((m = reXhr.exec(html)) !== null) {
    push(m.index, "fetch", m[5] ?? m[6] ?? "");
  }
  out.sort((a, b) => a.index - b.index);
  return out.map((e) => ({ kind: e.kind, url: e.url }));
}

/** The page without comments and closed script/style blocks, in one linear scan. A block that is never closed stays. */
function markupOf(html: string): string {
  const reOpen = /<!--|<(script|style)\b/gi;
  const unclosed = new Set<string>();
  let out = "";
  let from = 0;
  let m: RegExpExecArray | null;
  while ((m = reOpen.exec(html)) !== null) {
    const kind = m[1]?.toLowerCase() ?? "comment";
    if (unclosed.has(kind)) continue;
    // A browser ends a comment at `--!>` too.
    const reClose = kind === "comment" ? /--!?>/g : kind === "script" ? /<\/script\s*>/gi : /<\/style\s*>/gi;
    reClose.lastIndex = reOpen.lastIndex;
    if (!reClose.exec(html)) {
      unclosed.add(kind);
      continue;
    }
    out += html.slice(from, m.index);
    from = reOpen.lastIndex = reClose.lastIndex;
  }
  return out + html.slice(from);
}

/** Light accessibility lint for a page source. Regex based and conservative: when unsure it stays silent. */
export function findA11yIssues(html: string): string[] {
  const issues: string[] = [];
  const src = markupOf(html);
  const htmlM = /<html\b[^>]*>/i.exec(src);
  const hasHead = /<head\b/i.test(src);
  if (htmlM && !/\blang\s*=/i.test(htmlM[0])) issues.push("missing-lang");
  if (htmlM || hasHead) {
    const t = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(src);
    if (!t || t[1].replace(/<[^>]*>/g, "").trim() === "") issues.push("missing-title");
  }
  if ((src.match(/<img\b[^>]*>/gi) ?? []).some((tag) => !/\balt\s*=/i.test(tag))) issues.push("img-missing-alt");
  const labelFor = new Set<string>();
  let m: RegExpExecArray | null;
  const reLabel = /<label\b[^>]*\bfor\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  while ((m = reLabel.exec(src)) !== null) labelFor.add(m[1] ?? m[2] ?? m[3] ?? "");
  const wrapped: Array<[number, number]> = [];
  const reWrap = /<label\b[^>]*>([\s\S]*?)<\/label\s*>/gi;
  while ((m = reWrap.exec(src)) !== null) wrapped.push([m.index, m.index + m[0].length]);
  const reField = /<(input|select|textarea)\b[^>]*>/gi;
  while ((m = reField.exec(src)) !== null) {
    const tag = m[0];
    const at = m.index;
    if (wrapped.some(([s, e]) => at > s && at < e)) continue;
    const type = /\btype\s*=\s*["']?(\w+)/i.exec(tag)?.[1]?.toLowerCase();
    if (m[1].toLowerCase() === "input" && type && ["hidden", "submit", "button", "reset", "image"].includes(type)) continue;
    if (/\baria-label(?:ledby)?\s*=/i.test(tag)) continue;
    const id = /\bid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    if (id && labelFor.has(id[1] ?? id[2] ?? id[3] ?? "")) continue;
    issues.push("input-missing-label");
    break;
  }
  let prev = 0;
  const reHeading = /<h([1-6])\b/gi;
  while ((m = reHeading.exec(src)) !== null) {
    const level = Number(m[1]);
    if (prev === 0 && level !== 1) break;
    if (prev !== 0 && level > prev + 1) {
      issues.push("heading-skip");
      break;
    }
    prev = level;
  }
  const reButton = /<button\b([^>]*)>([\s\S]*?)<\/button\s*>/gi;
  while ((m = reButton.exec(src)) !== null) {
    if (/\baria-label(?:ledby)?\s*=/i.test(m[1])) continue;
    if (/<(img|svg)\b/i.test(m[2])) continue;
    if (m[2].replace(/<[^>]*>/g, "").replace(/&nbsp;|\s/g, "") === "") {
      issues.push("button-no-name");
      break;
    }
  }
  return issues;
}

const CSP_META =
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data: blob:; font-src data:; media-src data: blob:">';

export function preparePage(html: string, theme?: Theme): string {
  let out = html;
  if (theme === "dark" || theme === "light") {
    const tagM = /<html\b[^>]*>/i.exec(out);
    if (tagM) {
      const tag = tagM[0];
      let next: string;
      if (/data-theme\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i.test(tag)) {
        next = tag.replace(/data-theme\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, 'data-theme="' + theme + '"');
      } else {
        next = tag.replace(/>$/, ' data-theme="' + theme + '">');
      }
      out = out.slice(0, tagM.index) + next + out.slice(tagM.index + tag.length);
    } else {
      const wrapper = '<html data-theme="' + theme + '">';
      const dt = /<!doctype\b[^>]*>/i.exec(out);
      if (dt) {
        const pos = dt.index + dt[0].length;
        out = out.slice(0, pos) + wrapper + out.slice(pos);
      } else {
        out = wrapper + out;
      }
    }
  }
  const hasThemeStyle = /id\s*=\s*["']xiegent-theme["']/i.test(out);
  const headM = /<head\b[^>]*>/i.exec(out);
  const htmlM = /<html\b[^>]*>/i.exec(out);
  let pos: number;
  if (headM) {
    pos = headM.index + headM[0].length;
  } else if (htmlM) {
    pos = htmlM.index + htmlM[0].length;
  } else {
    const dt = /<!doctype\b[^>]*>/i.exec(out);
    if (dt) pos = dt.index + dt[0].length;
    else pos = 0;
  }
  let inject = "";
  if (!/<meta\b[^>]*\bcharset\s*=/i.test(out.slice(0, 4096))) {
    inject += '<meta charset="utf-8">';
  }
  if (headM && !/<meta\b[^>]*\bname\s*=\s*["']?viewport\b/i.test(out)) {
    inject += '<meta name="viewport" content="width=device-width, initial-scale=1">';
  }
  if (!hasThemeStyle) {
    const darkCss = varsCss(THEME_VARS.dark);
    const lightCss = varsCss(THEME_VARS.light);
    inject += '<style id="xiegent-theme">:root{color-scheme:dark;' + darkCss + '}@media (prefers-color-scheme: light){:root:not([data-theme=dark]){color-scheme:light;' + lightCss + '}}:root[data-theme=light]{color-scheme:light;' + lightCss + '}html{background:var(--background);color:var(--foreground);font-family:var(--font-sans);line-height:1.5}body{margin:0}code,pre,kbd,samp{font-family:var(--font-mono)}</style>';
  }
  if (inject) out = out.slice(0, pos) + inject + out.slice(pos);
  // The CSP goes in unconditionally, first thing after the doctype, so it governs every element of the page.
  // Skipping it when the input "looks prepared" would let the page switch it off; a second identical policy is harmless
  // (browsers enforce every policy). It also covers what findNetworkRefs cannot see, such as entity-encoded URLs.
  // Only a doctype that opens the document counts (optional BOM and whitespace before it). A doctype found later can sit
  // inside a comment, and comments cannot be skipped safely ("<!-->" closes at once in a browser), so anything else
  // puts the CSP at the very start.
  const dt = /^\uFEFF?\s*<!doctype\b[^>]*>/i.exec(out);
  const at = dt ? dt[0].length : 0;
  return out.slice(0, at) + CSP_META + out.slice(at);
}

/**
 * Narrowest window the headless browser honours. Measured on this machine:
 * Edge clamps --window-size to 496 px and Chrome to ~504 px, so asking for
 * 390 px screenshots a 496 px layout cropped to 390. Windows narrower than
 * this are rendered through a wrapper (buildPreviewWrapper) instead.
 */
export const PREVIEW_MIN_WINDOW_WIDTH = 520;

/**
 * Blink preferredColorScheme numbers, verified against Edge/Chrome:
 * 0 = dark, 1 = light (2/3 mean no-preference, both media queries false).
 */
export const PREFERRED_COLOR_SCHEME: Record<Theme, string> = { dark: "0", light: "1" };

/** Window width for a preview shot: pad narrow views up so the browser does not clamp them. */
export function previewWindowWidth(width: number): number {
  return Math.max(width, PREVIEW_MIN_WINDOW_WIDTH);
}

/** Extra browser flag forcing prefers-color-scheme for a preview shot. */
export function colorSchemeFlag(theme: Theme): string {
  return "--blink-settings=preferredColorScheme=" + PREFERRED_COLOR_SCHEME[theme];
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Wrapper document for a narrow preview shot. The window opens at
 * previewWindowWidth(width) so the browser keeps its real size, and the
 * prepared page loads in a width-wide iframe so it lays out at exactly
 * width CSS px at the left of the screenshot. The wrapper carries no CSP of
 * its own (a default-src 'none' policy would block the file: frame); the
 * framed page keeps the CSP that preparePage injected, which still governs it.
 */
export function buildPreviewWrapper(frameUrl: string, width: number, height: number): string {
  const style = "html,body{margin:0;padding:0;background:#7f7f7f}iframe{display:block;width:" + width + "px;height:" + height + "px;border:0;margin:0;padding:0}";
  return '<!doctype html><html><head><meta charset="utf-8"><style>' + style + '</style></head><body><iframe src="' + escapeAttr(frameUrl) + '"></iframe></body></html>';
}

export function pageFileName(title: string, now: number): string {
  let slug = title.replace(/[\\/:*?"<>|]/g, "").replace(/[\x00-\x1f\x7f]/g, "");
  slug = slug.trim().replace(/\s+/g, "-");
  slug = slug.replace(/^-+|-+$/g, "");
  if (slug.length > 60) {
    slug = slug.slice(0, 60).replace(/-+$/g, "");
  }
  if (!slug) slug = "page";
  const base36 = Math.trunc(now).toString(36);
  return slug + "-" + base36 + ".html";
}

export const DEFAULT_WIDTHS = [800, 390];
export const DEFAULT_HEIGHT = 900;
export const MIN_WIDTH = 320;
export const MAX_WIDTH = 1600;
export const MIN_HEIGHT = 200;
export const MAX_HEIGHT = 3000;

export const PATH_BROWSERS = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "microsoft-edge"];
export const WSL_BROWSERS = [
  "/mnt/c/Program Files/Google/Chrome/Application/chrome.exe",
  "/mnt/c/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/mnt/c/Program Files/Microsoft/Edge/Application/msedge.exe",
];

/** Native Windows browser paths from env roots; built with path.win32.join so the strings match on any OS. */
export function win32Browsers(env: Record<string, string | undefined>): string[] {
  const programFiles = env.ProgramFiles || "C:\\Program Files";
  const programFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const list = [
    path.win32.join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
    path.win32.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
  ];
  if (env.LOCALAPPDATA) {
    list.push(path.win32.join(env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"));
  }
  list.push(
    path.win32.join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
    path.win32.join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
  );
  return list;
}

/** The program inside each browser app of macOS, in /Applications and in the user's own Applications folder: none of them is on PATH. */
export function darwinBrowsers(home: string): string[] {
  return ["/Applications", path.posix.join(home, "Applications")].flatMap((dir) =>
    ["Google Chrome", "Chromium", "Microsoft Edge", "Brave Browser"].map((name) => path.posix.join(dir, `${name}.app`, "Contents", "MacOS", name)),
  );
}

export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** Clamp preview widths/height to the browser limits; empty or missing widths fall back to the defaults. */
export function resolvePreviewSize(widths?: unknown, height?: unknown): { widths: number[]; height: number } {
  const raw = Array.isArray(widths) && widths.length > 0 ? widths : DEFAULT_WIDTHS;
  return {
    widths: raw.map((w) => clampInt(w, MIN_WIDTH, MAX_WIDTH, DEFAULT_WIDTHS[0])),
    height: clampInt(height, MIN_HEIGHT, MAX_HEIGHT, DEFAULT_HEIGHT),
  };
}

/** Error result listing every network load; the caller writes nothing. */
export function networkRefusal(refs: NetworkRef[]) {
  const lines = refs.map((r) => `${r.kind} ${r.url}`);
  return {
    content: [
      {
        type: "text" as const,
        text: `Refusing to render a page that loads network resources. Inline every script, style, font, image, and fetch as data: URIs:\n${lines.map((l) => `- ${l}`).join("\n")}`,
      },
    ],
    details: { networkRefs: lines },
    isError: true as const,
  };
}

/**
 * Error result when the HTML looks cut off mid-generation (an unclosed
 * src="data:... attribute, or <html without </html>); undefined when it is
 * whole. Fragments with no <html tag pass. Linear scan, no backtracking.
 */
export function truncationRefusal(html: string) {
  let reason: string | undefined;
  const reData = /\bsrc\s*=\s*(["'])data:/gi;
  let m: RegExpExecArray | null;
  while ((m = reData.exec(html)) !== null) {
    if (html.indexOf(m[1], reData.lastIndex) === -1) {
      reason = 'an <img src="data:... attribute is never closed';
      break;
    }
  }
  // Text inside a script may name <html>; a page cut off inside its script has no closing tag there and is still judged.
  const markup = reason ? "" : markupOf(html);
  if (/<html\b/i.test(markup) && !/<\/html\s*>/i.test(markup)) reason = "<html> is opened but </html> is missing";
  if (!reason) return undefined;
  return {
    content: [{ type: "text" as const, text: `Refusing to open a truncated HTML page: ${reason}. Regenerate the page shorter and pass the whole file.` }],
    details: { truncated: reason },
    isError: true as const,
  };
}

/** Browser lookup order: XIEGENT_BROWSER, then each PATH name in list order, then the WSL list only when isWsl, then the places where this system installs browsers when given (win32Browsers, darwinBrowsers). */
export function pickBrowser(opts: {
  env: string | undefined;
  isWsl: boolean;
  onPath: (name: string) => string | undefined;
  exists: (path: string) => boolean;
  installed?: string[];
}): string | undefined {
  if (opts.env) return opts.env;
  for (const name of PATH_BROWSERS) {
    const found = opts.onPath(name);
    if (found) return found;
  }
  if (opts.isWsl) {
    for (const p of WSL_BROWSERS) {
      if (opts.exists(p)) return p;
    }
  }
  return opts.installed?.find((p) => opts.exists(p));
}

export interface ShotResult {
  view: { theme: Theme; width: number };
  png: string;
  ok: boolean;
  data?: string;
  error?: string;
}

/** One result line for a preview shot; byte-identical to the previous inline formatting. */
export function formatShotLine(shot: ShotResult, height: number): string {
  const windowWidth = previewWindowWidth(shot.view.width);
  const narrowNote = shot.view.width < PREVIEW_MIN_WINDOW_WIDTH ? ` (screenshot is ${windowWidth} px wide; the page occupies the left ${shot.view.width} px)` : "";
  if (shot.ok && shot.data) {
    return `${shot.view.theme} ${shot.view.width}x${height}: ${shot.png}${narrowNote}`;
  }
  return `${shot.view.theme} ${shot.view.width}x${height}: FAILED: ${shot.error ?? "unknown error"}`;
}

/** Runs fn over items with at most `limit` in flight (min 1); results keep input order. */
export async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  const count = Math.min(items.length, Math.max(1, Math.floor(limit) || 1));
  await Promise.all(Array.from({ length: count }, worker));
  return results;
}
