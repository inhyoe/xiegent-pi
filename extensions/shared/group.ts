/**
 * Xiegent extension groups: load several sub-extensions as one pi extension.
 *
 * pi drops EVERY registration of an extension whose factory throws, so a group
 * must never rethrow: each sub-factory runs in its own try/catch, in order, and
 * a failure is reported (stderr now, a `session_start` notice once the UI is
 * up) while the remaining subs still load. A sub that fails half-way may leave
 * the handlers it had already registered in place; that is the same as when it
 * ran as a stand-alone extension that threw late, except the group survives.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type SubFactory = (pi: ExtensionAPI) => void | Promise<void>;

export async function runGroup(pi: ExtensionAPI, groupName: string, subs: Array<[name: string, factory: SubFactory]>): Promise<void> {
	const failures: string[] = [];
	for (const [name, factory] of subs) {
		try {
			await factory(pi);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			failures.push(`${groupName}: ${name} failed to load: ${message}`);
			try {
				console.error(`[${groupName}] ${name} failed to load: ${message}`);
			} catch {
				// Reporting must not break loading.
			}
		}
	}
	if (failures.length === 0) return;
	try {
		pi.on("session_start", (_event: any, ctx: any) => {
			try {
				for (const line of failures) ctx?.ui?.notify?.(line, "error");
			} catch {
				// Reporting must not break the session.
			}
		});
	} catch {
		// Registering the notice failed; stderr already has the failures.
	}
}
