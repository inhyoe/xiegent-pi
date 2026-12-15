import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { startUiSession } from "../extensions/shared/ui-language.ts";
import { tmpDir } from "./tmp.mjs";
import { registerRoleModelRecommend, runRoleModelRecommendation } from "../extensions/role-model-recommend.ts";
import { createOptionalChecklistComponent } from "../extensions/setup-flow/optional.ts";
import { renderRecommendationTable, tableCopy } from "../extensions/setup-flow/recommend.ts";
import { runLoginAndRecommendStep, runSetupFlow, sanitizeGitOriginUrl } from "../extensions/setup-flow/setup.ts";
import { formatSetupMessage, setupMessages } from "../extensions/setup-flow/ui-copy.ts";
import { startupMessages } from "../extensions/xiegent-ux/portable-env/notices.ts";
import { mappingLabels } from "../extensions/xiegent-task/mapping-labels.ts";

function settings(language) {
	const agentDir = tmpDir("xg-setup-lang-");
	fs.writeFileSync(path.join(agentDir, "xiegent-ui.json"), JSON.stringify({ version: 1, language }));
	return { agentDir, homedir: agentDir, env: {} };
}

test("every setup, recommendation and mapping key has matching named arguments in both languages", () => {
	const sentinel = {
		overview: { roles: 123, personal: 456 },
		restart: { count: 123, runtime: "pi-bolt" },
		missingLogin: { providers: "example/provider" },
		remaining: { count: 123 },
		skipped: { count: 123, os: "platform", names: "items-here" },
	};
	const keys = (dict) => Object.keys(dict).sort();
	const parameters = (value) => [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
	for (const { en, ko } of [setupMessages, tableCopy, mappingLabels, startupMessages]) {
		assert.deepEqual(keys(en), keys(ko));
		for (const name of keys(en)) {
			assert.equal(typeof en[name], typeof ko[name], name);
			if (typeof en[name] === "function") {
				for (const formatter of [en[name], ko[name]]) {
					const result = formatter(sentinel[name]);
					for (const value of Object.values(sentinel[name])) assert.ok(result.includes(String(value)), name);
					if (formatter === en[name]) assert.doesNotMatch(result, /[가-힣]/);
					assert.doesNotMatch(result, /undefined/);
				}
			} else {
				assert.ok(en[name].trim() && ko[name].trim(), name);
				assert.doesNotMatch(en[name], /[가-힣]/, name);
				assert.deepEqual(parameters(en[name]), parameters(ko[name]), name);
			}
		}
	}
	// A private URL or translated-looking text must remain data, not become another template.
	const origin = "내저장소/{overlay}/$&";
	assert.equal(formatSetupMessage(setupMessages.en.EXISTING_REPO, { origin, overlay: "example" }),
		"Existing private repository — origin: 내저장소/{overlay}/$&, example");
	const remote = new URL("https://example.org/a/b?view=demo#fragment");
	remote.username = "demo";
	remote.password = String(42);
	assert.equal(sanitizeGitOriginUrl(remote.href, "en"), "https://example.org/a/b");
});

for (const language of ["ko", "en"]) {
	test(language + ": setup uses the same diagnostic, repository and login decisions", async () => {
		const opts = settings(language);
		const messages = [];
		const copy = setupMessages[language];
		const ctx = {
			hasUI: true,
			ui: {
				notify: (text) => messages.push(text),
				confirm: (title, body) => { messages.push(title, body); return false; },
				select: (title, choices) => { messages.push(title, ...choices); return choices[1]; },
			},
		};
		const check = { id: "node", label: "Node.js", status: "warn", fix: "node --version" };
		const result = await runSetupFlow(ctx, {
			...opts,
			commandRunner: (req) => {
				assert.equal(req.env.XIEGENT_DIAGNOSTIC_LANGUAGE, language);
				assert.equal(req.args.at(-1), "--json");
				return { ok: true, exitCode: 0, stdout: JSON.stringify([check]), stderr: "" };
			},
			runRecommendation: () => assert.fail("not before the user logs in"),
		});
		assert.equal(result.status, "awaiting-login-resume");
		assert.equal(result.privateRepo.status, "skipped-no");
		assert.equal(result.diagnostics.checks[0].id, "node");
		assert.ok(messages.includes(copy.PRIVATE_REPO_CONFIRM_TITLE));
		assert.ok(messages.includes(copy.LOGIN_CHOICE_NOW));
		assert.ok(messages.includes(copy.MSG_LOGIN_DEFERRED));
		assert.match(messages.join("\n"), /\/login openai-codex/);
		if (language === "en") assert.doesNotMatch(messages.join("\n"), /[가-힣]/);
		else assert.match(messages.join("\n"), /[가-힣]/);
		ctx.ui.select = () => setupMessages[language === "en" ? "ko" : "en"].LOGIN_CHOICE_NOW;
		assert.equal((await runLoginAndRecommendStep(ctx, opts)).status, "deferred-for-login", "stale labels cannot trigger a choice");
		assert.deepEqual(fs.readdirSync(opts.agentDir), ["xiegent-ui.json"]);
	});

	test(language + ": recommendation preview never writes without consent and retains model IDs", async () => {
		const opts = settings(language);
		const role = { other: ["foo", "bar"], hard: ["foo", "bar"] };
		const shippedTable = {
			version: 1, models: { foo: { pi: { ref: "provider/foo" } }, bar: { pi: { ref: "provider/bar" } } },
			roles: { planner: role, backend: role, reviewer: role },
		};
		const seen = [];
		const ctx = { hasUI: true, ui: {
			notify: (message) => seen.push(message),
			confirm: (title, text) => { seen.push(title, text); return false; },
		} };
		const out = await runRoleModelRecommendation(ctx, {
			...opts, shippedTable, checkLogin: (ref) => ref.endsWith("/foo") ? "no-login" : undefined,
		});
		assert.equal(out.status, "declined");
		assert.equal(out.saved, false);
		assert.deepEqual(out.delta.roles.planner.other, ["bar", "foo"]);
		assert.ok(seen.includes(setupMessages[language].ROLE_MSG_CONFIRM_TITLE));
		assert.ok(out.tableText.includes(tableCopy[language]["no-login"]));
		assert.equal(renderRecommendationTable({ ok: false }, language), tableCopy[language].unavailable);
		if (language === "en") assert.doesNotMatch(seen.join("\n"), /[가-힣]/);
		assert.deepEqual(fs.readdirSync(opts.agentDir), ["xiegent-ui.json"]);
	});

	test(language + ": narrow checklist wraps the disclosure and returns only stable skill IDs", () => {
		let selection;
		const screen = createOptionalChecklistComponent({
			language, initialSelected: [], done: (value) => { selection = value; },
		});
		for (const width of [20, 35, 80]) {
			const lines = screen.render(width);
			for (const line of lines) {
				const columns = [...line].reduce((n, c) => n + (/[가-힣]/.test(c) ? 2 : 1), 0);
				assert.ok(columns <= width, line);
			}
			const text = lines.join("").replace(/\s+/g, "");
			assert.ok(text.includes(setupMessages[language]["item.ui-design/impeccable"].replace(/\s+/g, "")));
			if (language === "en") assert.doesNotMatch(text, /[가-힣]/);
		}
		screen.handleInput(" ");
		screen.handleInput("\r");
		assert.deepEqual(selection, { confirmed: true, selectedIds: ["security-review"] });
	});
}

test("registered commands use the active agent profile, not translated labels or an arbitrary settings override", async () => {
	const { agentDir } = settings("en");
	const otherDir = settings("ko").agentDir;
	const commands = {};
	const handlers = {};
	registerRoleModelRecommend({
		registerCommand: (id, spec) => { commands[id] = { ...spec }; },
		on: (id, fn) => { handlers[id] = fn; },
	}, {
		env: { PI_CODING_AGENT_DIR: agentDir, XIEGENT_LANGUAGE: "ko" },
		settingsPath: path.join(otherDir, "settings.json"),
		commandRunner: () => ({ ok: false, stdout: "bad output", stderr: "example", exitCode: 1 }),
	});
	startUiSession(agentDir, "first", false);
	const setup = commands["xiegent-setup"];
	assert.equal(setup.description, setupMessages.en.SETUP_DESC);
	const messages = [];
	await setup.handler("", { hasUI: true, ui: { notify: (text) => messages.push(text) } });
	assert.deepEqual(messages, [setupMessages.en.MSG_DIAG_ERROR]);
	fs.writeFileSync(path.join(agentDir, "xiegent-ui.json"), JSON.stringify({ version: 1, language: "ko" }));
	assert.equal(setup.description, setupMessages.en.SETUP_DESC);
	startUiSession(agentDir, "next", false);
	handlers.session_start();
	assert.equal(commands["xiegent-setup"].description, setupMessages.ko.SETUP_DESC);
	assert.equal(commands["xiegent-setup"].handler, setup.handler);
	assert.equal(Object.keys(commands).length, 2);
	assert.equal(commands["xiegent-recommend-models"].description, setupMessages.ko.RECOMMEND_DESC);
});
