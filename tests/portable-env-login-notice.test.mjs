// R6 missing login notice (extensions/xiegent-ux/portable-env/login-notice.ts,
// private design notes): required providers from the active settings and
// task config, missing ones by key presence only (no token value anywhere), the exact one-line
// notice, the 10-name cap and the corrupt-auth fallback. Fake auth files in temp dirs only.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { tmpDir } from "./tmp.mjs";

const MODULE = await import(new URL("../extensions/xiegent-ux/portable-env/login-notice.ts", import.meta.url).href);
const SHARED = await import(new URL("../extensions/shared/portable-env.ts", import.meta.url).href);

const TOKEN = "tok_secret_12345";

function agentDirWithAuth(value) {
	const agentDir = tmpDir("login-agent-");
	fs.writeFileSync(path.join(agentDir, "xiegent-ui.json"), JSON.stringify({ version: 1, language: "en" }));
	fs.writeFileSync(path.join(agentDir, "auth.json"), typeof value === "string" ? value : JSON.stringify(value, null, 2));
	return agentDir;
}

test("requiredProviders: defaultProvider, enabledModels prefixes and every task role model, deduped and alphabetical", () => {
	const settings = {
		defaultProvider: "anthropic",
		enabledModels: ["anthropic/claude-sonnet-5-5", "google/antigravity-gemini-4-hydrogen", "no-slash-model"],
	};
	const taskConfig = {
		agents: {
			explore: { model: "commandcode/deepseek/deepseek-v4.1-flash-fast", fallback: ["google/antigravity-gemini-3.8-flash"] },
			librarian: { model: "" },
			backend: { model: "anthropic/claude-sonnet-5-5", route: { simple: ["commandcode/deepseek/deepseek-v4.1-flash-fast"] } },
			qa: { model: "vendor-sdk/model-b", panel: ["antigravity/gemini-3.8-flash"] },
		},
	};
	assert.deepEqual(MODULE.requiredProviders(settings, taskConfig), [
		"anthropic",
		"antigravity",
		"commandcode",
		"google",
		"vendor-sdk",
	]);
	assert.deepEqual(MODULE.requiredProviders(undefined, undefined), []);
});

test("missingLogins: a stored provider is satisfied, an unstored one is missing, and the token value never leaves auth.json", () => {
	const agentDir = agentDirWithAuth({ anthropic: { type: "api_key", key: TOKEN } });
	const result = MODULE.missingLogins({ agentDir, env: {}, providers: ["google", "anthropic"] });
	assert.deepEqual(result, { missing: ["google"] });
	assert.equal(JSON.stringify(result).includes(TOKEN), false);

	const notice = MODULE.formatMissingLoginNotice(result.missing);
	assert.equal(notice, "xiegent: missing login for google — run /login");
	assert.equal(notice.includes(TOKEN), false);
});

test("missingLogins: the provider's API key environment variable counts as a local login", () => {
	const agentDir = agentDirWithAuth({});
	assert.deepEqual(MODULE.missingLogins({ agentDir, env: { GEMINI_API_KEY: TOKEN }, providers: ["google"] }), {
		missing: [],
	});
	assert.deepEqual(MODULE.missingLogins({ agentDir, env: {}, providers: ["google"] }), { missing: ["google"] });
});

test("missingLogins: a missing or corrupt auth file gives unverifiable without throwing, and the fallback line is fixed", () => {
	const missingFile = MODULE.missingLogins({ agentDir: tmpDir("login-empty-"), env: {}, providers: ["google"] });
	assert.deepEqual(missingFile, { unverifiable: true });

	const corrupt = MODULE.missingLogins({ agentDir: agentDirWithAuth("{broken"), env: {}, providers: ["google"] });
	assert.deepEqual(corrupt, { unverifiable: true });

	assert.equal(
		MODULE.MISSING_LOGIN_FALLBACK_NOTICE,
		"xiegent: could not verify local logins — run /login if a provider fails",
	);
});

test("formatMissingLoginNotice: no missing provider gives no notice", () => {
	assert.equal(MODULE.formatMissingLoginNotice([]), "");
});

test("formatMissingLoginNotice: alphabetical, and more than 10 names become 10 names plus 외 N개", () => {
	const names = ["zulu", "alpha", "mike", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliett"];
	const notice = MODULE.formatMissingLoginNotice(names);
	assert.equal(
		notice,
		"xiegent: missing login for alpha, bravo, charlie, delta, echo, foxtrot, golf, hotel, india, juliett and 2 more — run /login",
	);
	assert.equal(
		MODULE.formatMissingLoginNotice(names, "ko"),
		"xiegent: 로그인 필요: alpha, bravo, charlie, delta, echo, foxtrot, golf, hotel, india, juliett 외 2개 — /login을 실행하세요",
	);
});

test("checkMissingLoginNotice: a missing provider is shown exactly once per session and the token never appears (6-1)", () => {
	const KEY = SHARED.PORTABLE_ENV_STATE_KEY;
	delete globalThis[KEY];
	try {
		const agentDir = agentDirWithAuth({ anthropic: { key: TOKEN } });
		const opts = {
			agentDir,
			env: {},
			sessionKey: "ses-6-1",
			settings: { defaultProvider: "anthropic", enabledModels: ["google/antigravity-gemini-4-hydrogen"] },
			taskConfig: {},
		};
		const first = MODULE.checkMissingLoginNotice(opts);
		assert.equal(first, "xiegent: missing login for google — run /login");
		assert.equal(MODULE.checkMissingLoginNotice(opts), undefined);
		assert.equal(MODULE.checkMissingLoginNotice({ ...opts, sessionKey: "ses-6-1-other" }), first);
		assert.equal(JSON.stringify([first]).includes(TOKEN), false);
	} finally {
		delete globalThis[KEY];
	}
});

test("checkMissingLoginNotice: all logged in stays silent without burning the slot, a corrupt auth file falls back once (6-2)", () => {
	const KEY = SHARED.PORTABLE_ENV_STATE_KEY;
	delete globalThis[KEY];
	try {
		const agentDir = agentDirWithAuth({ anthropic: { key: TOKEN } });
		const base = { agentDir, env: {}, sessionKey: "ses-6-2", taskConfig: {} };
		assert.equal(MODULE.checkMissingLoginNotice({ ...base, settings: { defaultProvider: "anthropic" } }), undefined);
		assert.equal(
			MODULE.checkMissingLoginNotice({ ...base, settings: { enabledModels: ["google/antigravity-gemini-4-hydrogen"] } }),
			"xiegent: missing login for google — run /login",
		);

		const corruptOpts = {
			agentDir: agentDirWithAuth("{broken"),
			env: {},
			sessionKey: "ses-6-2-corrupt",
			settings: { enabledModels: ["google/antigravity-gemini-4-hydrogen"] },
			taskConfig: {},
		};
		const fallback = MODULE.checkMissingLoginNotice(corruptOpts);
		assert.equal(fallback, MODULE.MISSING_LOGIN_FALLBACK_NOTICE);
		assert.equal(MODULE.checkMissingLoginNotice(corruptOpts), undefined);
		assert.equal(JSON.stringify([fallback]).includes(TOKEN), false);
	} finally {
		delete globalThis[KEY];
	}
});

// A role is covered when any of its candidates (task config model/fallback, or the owner's role-model-table.json
// merged over the shipped table) has a local login: its other, unlogged providers are not warned about.
const SHIPPED_TABLE = {
	version: 1,
	models: {
		"claude-sonnet-5-5": { pi: { ref: "anthropic/claude-sonnet-5-5", canEdit: true } },
		"gpt-6.1-terra": { pi: { ref: "openai-codex/gpt-6.1-terra", canEdit: true } },
	},
	roles: { backend: { hard: ["claude-sonnet-5-5"], other: ["claude-sonnet-5-5"] } },
};
const BACKEND_ONLY_ANTHROPIC = { agents: { backend: { model: "anthropic/claude-opus-5-5", fallback: ["anthropic/claude-sonnet-5-5"] } } };

let sessionSeq = 0;
function loginNotice({ auth, taskConfig, settings = {}, userTable }) {
	const KEY = SHARED.PORTABLE_ENV_STATE_KEY;
	delete globalThis[KEY];
	try {
		const agentDir = agentDirWithAuth(auth);
		const shippedRoleTablePath = path.join(agentDir, "shipped-role-model-table.json");
		fs.writeFileSync(shippedRoleTablePath, JSON.stringify(SHIPPED_TABLE));
		if (userTable !== undefined) {
			fs.writeFileSync(path.join(agentDir, "role-model-table.json"), typeof userTable === "string" ? userTable : JSON.stringify(userTable));
		}
		return MODULE.checkMissingLoginNotice({
			agentDir,
			env: {},
			sessionKey: `ses-cover-${++sessionSeq}`,
			settings,
			taskConfig,
			shippedRoleTablePath,
		});
	} finally {
		delete globalThis[KEY];
	}
}

test("checkMissingLoginNotice: a role whose fallback is logged in is covered, and one with no login at all still warns", () => {
	const taskConfig = {
		agents: { explore: { model: "commandcode/deepseek/deepseek-v4.1-flash-fast", fallback: ["anthropic/claude-sonnet-5-5"] } },
	};
	assert.equal(loginNotice({ auth: { anthropic: { key: TOKEN } }, taskConfig }), undefined);
	assert.equal(loginNotice({ auth: { "openai-codex": { key: TOKEN } }, taskConfig }), "xiegent: missing login for anthropic, commandcode — run /login");
});

test("checkMissingLoginNotice: the owner's role-model-table.json candidate that is logged in covers the role", () => {
	const userTable = { roles: { backend: { hard: ["gpt-6.1-terra"], other: ["gpt-6.1-terra"] } } };
	const auth = { "openai-codex": { key: TOKEN } };
	assert.equal(loginNotice({ auth, taskConfig: BACKEND_ONLY_ANTHROPIC, userTable }), undefined);
	// Positive control: without the owner's table the same login does not cover the anthropic-only role.
	assert.equal(loginNotice({ auth, taskConfig: BACKEND_ONLY_ANTHROPIC }), "xiegent: missing login for anthropic — run /login");
});

test("checkMissingLoginNotice: an owner table whose candidates are not logged in either keeps the warning", () => {
	const userTable = { roles: { backend: { other: ["gpt-6.1-terra"] } } };
	assert.equal(
		loginNotice({ auth: { google: { key: TOKEN } }, taskConfig: BACKEND_ONLY_ANTHROPIC, userTable }),
		"xiegent: missing login for anthropic — run /login",
	);
});

test("checkMissingLoginNotice: a broken or wrong-typed owner table is ignored without throwing", () => {
	const auth = { "openai-codex": { key: TOKEN } };
	const expected = "xiegent: missing login for anthropic — run /login";
	for (const userTable of ["{broken", "[]", "42", { roles: "nope" }, { roles: { backend: { other: 7 } } }]) {
		assert.equal(loginNotice({ auth, taskConfig: BACKEND_ONLY_ANTHROPIC, userTable }), expected, JSON.stringify(userTable));
	}
});

test("checkMissingLoginNotice: settings providers are still checked and a role with no model or fallback asks for nothing", () => {
	const taskConfig = { agents: { librarian: { model: "", fallback: [] }, backend: { model: "anthropic/claude-opus-5-5", fallback: ["openai-codex/gpt-6.1-terra"] } } };
	const auth = { "openai-codex": { key: TOKEN } };
	assert.equal(loginNotice({ auth, taskConfig }), undefined);
	assert.equal(
		loginNotice({ auth, taskConfig, settings: { defaultProvider: "anthropic" } }),
		"xiegent: missing login for anthropic — run /login",
	);
});

test("checkMissingLoginNotice: a provider an uncovered role needs is named even when another role is covered", () => {
	const taskConfig = {
		agents: {
			backend: { model: "anthropic/claude-opus-5-5", fallback: ["openai-codex/gpt-6.1-terra"] },
			planner: { model: "anthropic/claude-opus-5-5", fallback: ["commandcode/deepseek/deepseek-v4.1-flash-fast"] },
		},
	};
	assert.equal(
		loginNotice({ auth: { "openai-codex": { key: TOKEN } }, taskConfig }),
		"xiegent: missing login for anthropic, commandcode — run /login",
	);
});

test("checkMissingLoginNotice: an unverifiable auth store still gives the fixed fallback line when roles ask for providers", () => {
	assert.equal(loginNotice({ auth: "{broken", taskConfig: BACKEND_ONLY_ANTHROPIC }), MODULE.MISSING_LOGIN_FALLBACK_NOTICE);
});
