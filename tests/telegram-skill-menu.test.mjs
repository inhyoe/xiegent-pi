import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { registerHooks } from "node:module";
import telegramSkillMenu from "../extensions/telegram-skill-menu/telegram-skill-menu.ts";
import { tmpDir } from "./tmp.mjs";

// The only imported bridge module is this stub. No Telegram API or real host runs.
const bridge = "data:text/javascript," + encodeURIComponent("export const registerTelegramCommand = spec => globalThis.mockTelegramRegister(spec)");
const unhook = registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === "@llblab/pi-telegram/commands") return { url: bridge, shortCircuit: true };
		return nextResolve(specifier, context);
	},
});

test.after(() => unhook.deregister());

function initialized(t, { skills = [], agentDir } = {}) {
	const commands = new Map();
	const menu = new Map();
	const handlers = new Map();
	const timers = [];
	const sent = [];
	let drafts = 0;
	const savedEnv = new Map(["PI_CODING_AGENT_DIR", "HOME", "USERPROFILE"].map(key => [key, process.env[key]]));
	const home = tmpDir("xg-tg-home-");
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	const fakeHomeAgent = path.join(os.homedir(), ".pi", "agent");
	fs.mkdirSync(fakeHomeAgent, { recursive: true });
	if (agentDir) process.env.PI_CODING_AGENT_DIR = agentDir;
	const fakeClock = Date.now;
	const delay = globalThis.setTimeout;
	Date.now = () => 1_000_000;
	t.after(() => {
		Date.now = fakeClock;
		globalThis.setTimeout = delay;
		delete globalThis.mockTelegramRegister;
		for (const [key, value] of savedEnv) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		handlers.get("session_shutdown")?.();
	});
	globalThis.mockTelegramRegister = (spec) => {
		menu.set(spec.name, spec);
		return () => menu.delete(spec.name);
	};
	telegramSkillMenu({
		getCommands: () => skills.map(name => ({ source: "skill", name: "skill:" + name })),
		on: (name, handler) => handlers.set(name, handler),
		registerCommand: (name, spec) => commands.set(name, spec),
		sendUserMessage: (message, opts) => {
			// Mirrors the installed host's dispatch condition; expansion is opt-in for Pi.sendUserMessage.
			sent.push([message, opts]);
			if (!opts.expandPromptTemplates) drafts++;
		},
	});
	return {
		start: () => handlers.get("session_start")(),
		menu, commands, timers, sent, fakeHomeAgent, get drafts() { return drafts; },
		fakeDelay: () => { globalThis.setTimeout = fn => { timers.push(fn); return 1; }; },
	};
}

test("Telegram reload expands the actual command and waits for idle before host reload", async t => {
	const agentDir = tmpDir("xg-tg-agent-");
	const h = initialized(t, { agentDir });
	await h.start();
	h.fakeDelay();
	const notes = [];
	await h.menu.get("reload").handler({ reply: async msg => { notes.push(msg); } });
	h.timers[0]();
	assert.equal(h.drafts, 0, "slash command must not be sent as model input");
	assert.deepEqual(h.sent, [["/tg-skill-reload", { deliverAs: "followUp", expandPromptTemplates: true }]]);
	assert.ok(fs.existsSync(path.join(agentDir, "tmp", "telegram-skill-menu-reload.json")));
	await h.menu.get("reload").handler({ reply: async msg => { notes.push(msg); } });
	assert.equal(h.timers.length, 1, "reload stamp bounds repeated requests");
	let idle;
	let reloaded = false;
	const finished = h.commands.get("tg-skill-reload").handler("", {
		waitForIdle: () => new Promise(resolve => { idle = resolve; }),
		reload: async () => { reloaded = true; },
	});
	assert.equal(reloaded, false, "must not reload during an active turn");
	idle();
	await finished;
	assert.equal(reloaded, true);
});

test("counts skill entries independently and caps an oversized config in the selected agentDir", async t => {
	const agentDir = tmpDir("xg-tg-menu-");
	const h = initialized(t, { agentDir, skills: Array.from({ length: 150 }, (_, i) => "fixture" + i) });
	fs.writeFileSync(path.join(h.fakeHomeAgent, "telegram-skill-menu.json"), JSON.stringify({ include: ["fixture149"], maxSkills: 150 }));
	fs.writeFileSync(path.join(agentDir, "telegram-skill-menu.json"), '{"maxSkills":150}');
	await h.start();
	assert.equal(h.menu.size, 51, "at most 50 skill commands plus one reload");
	assert.ok(h.menu.has("reload"));
	assert.ok(h.menu.has("fixture0"), "custom agent config wins over home defaults");
});
