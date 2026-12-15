/** Longest prefix that fits a UTF-8 byte budget. Buffer.write stops before an incomplete code point. */
export function utf8Prefix(text: string, limit: number): string {
	if (text.length <= limit && Buffer.byteLength(text) <= limit) return text;
	const buffer = Buffer.alloc(limit);
	const written = buffer.write(text, "utf8");
	return buffer.toString("utf8", 0, written);
}
