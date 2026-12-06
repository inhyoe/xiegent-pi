// Text helpers shared by the memory child runners and their failure notify lines.

/**
 * Strips the C0 control characters a child's argv/stdin cannot carry: NUL and
 * the other unprintable controls end up in prompts through raw tool output
 * (a `grep -a` over a binary). \t, \n and \r are kept.
 */
export function sanitizeChildText(text: string): string {
	// eslint-disable-next-line no-control-regex
	return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

/**
 * Caps a line sent to the UI. A provider error can embed the whole prompt
 * (tens of KB), which must not reach the notify line.
 */
export function capNotifyText(text: string, max = 300): string {
	return text.length <= max ? text : `${text.slice(0, max)}…`;
}

/**
 * Turns an error message into one log-safe line: every control character
 * (NUL, \n, \r, \t, …) becomes a space, whitespace runs collapse to one
 * space, and the result is capped. Callers pass the whole message already
 * masked, so the cut cannot leave a secret's prefix behind.
 */
export function logSafeText(masked: string, max = 300): string {
	// eslint-disable-next-line no-control-regex
	const spaced = masked.replace(/[\u0000-\u001F\u007F]/g, " ");
	return capNotifyText(spaced.replace(/\s+/g, " ").trim(), max);
}
