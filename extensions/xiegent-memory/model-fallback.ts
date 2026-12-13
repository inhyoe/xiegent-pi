import * as fs from "node:fs";
import * as path from "node:path";

type CredentialOptions = {
	agentDir: string;
	env?: NodeJS.ProcessEnv;
};

function authProviders(agentDir: string): Set<string> | undefined {
	try {
		const auth: unknown = JSON.parse(fs.readFileSync(path.join(agentDir, "auth.json"), "utf8"));
		if (auth && typeof auth === "object" && !Array.isArray(auth)) return new Set(Object.keys(auth));
	} catch {
		// Absence, unreadable files, and invalid JSON are all inconclusive.
	}
	return undefined;
}

function hasCredential(provider: string, env: NodeJS.ProcessEnv, providers?: Set<string>): boolean {
	return providers?.has(provider) === true
		|| Object.hasOwn(env, `${provider.toUpperCase().replaceAll("-", "_")}_API_KEY`)
		|| (provider === "google" && Object.hasOwn(env, "GEMINI_API_KEY"))
		|| (provider === "anthropic" && (Object.hasOwn(env, "ANTHROPIC_AUTH_TOKEN") || Object.hasOwn(env, "ANTHROPIC_OAUTH_TOKEN")))
		|| (provider === "azure" && Object.hasOwn(env, "AZURE_OPENAI_API_KEY"));
}

export function hasProviderCredential(provider: string, { agentDir, env = process.env }: CredentialOptions): boolean {
	return hasCredential(provider, env, authProviders(agentDir));
}

function modelProvider(model: unknown): string | undefined {
	if (typeof model !== "string") return undefined;
	const slash = model.indexOf("/");
	if (slash > 0 && model.slice(slash + 1).trim()) return model.slice(0, slash).trim() || undefined;
	return undefined;
}

type CandidateOptions = CredentialOptions & {
	configuredModel: string;
	configuredFallbacks?: unknown;
	sessionModel?: string;
};

export function resolveMemoryModelCandidates({
	configuredModel, configuredFallbacks, sessionModel, agentDir, env = process.env,
}: CandidateOptions): string[] {
	const providers = authProviders(agentDir);
	const candidates = new Set<string>();
	const primaryProvider = modelProvider(configuredModel);
	if (!providers || !primaryProvider || hasCredential(primaryProvider, env, providers)) candidates.add(configuredModel);
	if (Array.isArray(configuredFallbacks)) {
		for (const model of configuredFallbacks) {
			if (typeof model !== "string") continue;
			const provider = modelProvider(model);
			if (provider && hasCredential(provider, env, providers)) candidates.add(model);
		}
	}
	// The current pi model can use auth that was configured outside auth.json and the env.
	if (sessionModel && modelProvider(sessionModel)) candidates.add(sessionModel);
	return candidates.size ? [...candidates] : [configuredModel];
}

const ACCESS_ERROR = /\b(?:401|403|404|(?:no|missing|invalid|incorrect) (?:x-)?api[ -]key|not logged in|unauthenticated|unauthorized|forbidden|authentication failed|access denied|unknown model|model(?:[ \t]+[^\r\n]+?)?[ \t]+(?:not found|does not exist))\b/i;

export async function runWithModelFallback<T>(
	candidates: readonly string[], runner: (model: string) => Promise<T>, signal?: AbortSignal,
): Promise<T> {
	const abortError = () => new DOMException("Memory model run aborted", "AbortError");
	for (const model of candidates) {
		if (signal?.aborted) throw abortError();
		try {
			const result = await runner(model);
			if (signal?.aborted) throw abortError();
			return result;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const details = error as { name?: unknown; code?: unknown; status?: unknown; statusCode?: unknown } | null | undefined;
			if (signal?.aborted || details?.name === "AbortError" || details?.code === "ABORT_ERR" || /\babort(?:ed|error)\b/i.test(message)) throw abortError();
			const status = details?.status ?? details?.statusCode ?? details?.code;
			if (status !== 401 && status !== 403 && status !== 404 && !ACCESS_ERROR.test(message)) {
				// Never forward arbitrary provider text (including stderr or an error cause) to memory logs.
				const safe = /^(?:[45]\d\d (?:service unavailable|bad gateway|internal server error|too many requests|gateway timeout)|(?:reflection|tidy|wiki ingest) child (?:timed out after \d+ ms|failed with exit code \d+|produced no text answer))\b/i.exec(message);
				throw new Error(safe?.[0] ?? "Memory model request failed");
			}
		}
	}
	// Provider errors can echo rejected credentials. Never surface their text or cause.
	throw new Error("Memory model authentication or access failed (check login and model availability)");
}
