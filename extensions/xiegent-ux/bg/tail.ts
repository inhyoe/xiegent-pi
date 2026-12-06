/**
 * Log tail for a completion notification: the last N lines of a job's log, read from the last
 * 64 KB of the log (a job may write hundreds of MB).
 *
 * Order matters, and it is the spec's: mask first, cut after.
 * 1. Read a lookback buffer of the last 64 KB + 8 KB (the whole file when smaller).
 * 2. Run redactText on that WHOLE buffer, so a secret whose marker (`-----BEGIN … PRIVATE KEY-----`,
 *    `ghp_`, …) sits before the window is still matched and masked with its body.
 * 3. Keep only the last 64 KB of the redacted text. When that cut is not at byte 0 of the file the
 *    kept text opens with a partial line, whose beginning was never seen: drop it (up to and
 *    including its first newline). Dropping it can only remove text that step 2 already masked.
 * 4. Orphan PEM: a `-----END <…>PRIVATE KEY-----` line with no BEGIN before it in the kept text
 *    means the marker fell outside the lookback (a key body longer than 8 KB of lookback). The key
 *    body is still in the kept text, so everything from the start of the kept text through that END
 *    line is replaced with a marker.
 *
 * No pi imports: tests import this module directly.
 */
import * as fs from "node:fs";
import { redactText } from "../../shared/redact.ts";

export const TAIL_BYTES = 64 * 1024;
/** Extra bytes read before the 64 KB window so a secret's marker is seen before its body. */
export const LOOKBACK_BYTES = 8 * 1024;
export const TAIL_LINES = 30;
export const ORPHAN_PEM_MARK = "[REDACTED private key]";

const PEM_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

/** Index of the last END marker in `text`, or -1 when there is none. */
function lastPemEnd(text: string): number {
	const re = new RegExp(PEM_END.source, "g");
	let last = -1;
	for (let m = re.exec(text); m; m = re.exec(text)) last = m.index;
	return last;
}

/** The last `maxLines` lines of the log, masked. Missing or empty log -> "". */
export function tailLog(logPath: string, maxLines = TAIL_LINES, maxBytes = TAIL_BYTES, lookback = LOOKBACK_BYTES): string {
	let fd: number | undefined;
	try {
		const size = fs.statSync(logPath).size;
		if (size <= 0) return "";
		const readFrom = Math.max(0, size - (maxBytes + lookback));
		const buf = Buffer.alloc(size - readFrom);
		fd = fs.openSync(logPath, "r");
		fs.readSync(fd, buf, 0, buf.length, readFrom);
		// 2. Mask the whole lookback buffer, before any cutting.
		const masked = redactText(buf.toString("utf8"));
		// 3. Keep the last maxBytes of the masked text, then drop a partial first line.
		let kept = Buffer.from(masked, "utf8");
		let cutInsideFile = readFrom > 0;
		if (kept.length > maxBytes) {
			kept = kept.subarray(kept.length - maxBytes);
			cutInsideFile = true;
		}
		let text = kept.toString("utf8");
		if (cutInsideFile) {
			const nl = text.indexOf("\n");
			text = nl === -1 ? "" : text.slice(nl + 1);
		}
		// 4. A PEM whose BEGIN fell outside the lookback: its body is still here, so drop it all.
		const end = lastPemEnd(text);
		if (end !== -1) {
			const beforeEnd = text.slice(0, end);
			if (!PEM_BEGIN.test(beforeEnd)) {
				const endLineStop = text.indexOf("\n", end);
				text = endLineStop === -1 ? ORPHAN_PEM_MARK : `${ORPHAN_PEM_MARK}${text.slice(endLineStop)}`;
			}
		}
		const lines = text.split(/\r?\n/);
		// A trailing newline leaves one empty element; drop only that.
		if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
		return lines.slice(-maxLines).join("\n");
	} catch {
		return "";
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// Closing a file we already read is best-effort.
			}
		}
	}
}
