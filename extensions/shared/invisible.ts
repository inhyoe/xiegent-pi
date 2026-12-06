/**
 * Removes invisible characters by Unicode property, not by a character list, so a secret or a closing
 * tag split by a format / default-ignorable character is rejoined before later stages look at it.
 * Tab, LF and CR are kept (they are Cc, but meaningful whitespace).
 *
 * No pi imports: tests import this module directly.
 */

const INVISIBLE = /(?:(?![\t\n\r])\p{Cc})|\p{Cf}|\p{Default_Ignorable_Code_Point}/gu;

export function stripInvisible(text: string): string {
	return text.replace(INVISIBLE, "");
}
