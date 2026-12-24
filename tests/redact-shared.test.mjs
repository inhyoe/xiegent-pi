// extensions/shared/redact.ts holds the secret patterns and maskers (no pi imports);
// extensions/xiegent-review/redact/index.ts only wires them into pi hooks and re-exports `redact`.
// Every secret below is assembled from fragments at run time, so this file holds no
// real-looking key (and no mask placeholder) literally.
import assert from "node:assert/strict";
import { test } from "node:test";
import { hasContextCredential, redact, redactDeep, redactText } from "../extensions/shared/redact.ts";
import xiegentRedact, { redact as redactViaExtension } from "../extensions/xiegent-review/redact/index.ts";

const mark = (kind) => "[" + "REDAC" + "TED:" + kind + "]";

const apiKey = "s" + "k-ant-" + "A".repeat(24);
const awsKey = "AK" + "IA" + "ABCDEFGHIJKLMNOP";
const ghClassic = "gh" + "p_" + "b".repeat(24);
const ghPat = "github_" + "pat_" + "c".repeat(24);
const slackToken = "xo" + "xb-" + "d".repeat(14);
const googleKey = "AI" + "za" + "E".repeat(35);
const jwt = "ey" + "J" + "f".repeat(12) + "." + "g".repeat(12) + "." + "h".repeat(12);
const pemPayload = "MIIB" + "payload".repeat(6);
const pem = "-----BEGIN " + "PRIVA" + "TE KEY-----\n" + pemPayload + "\n-----END " + "PRIVA" + "TE KEY-----";
const bearerToken = "i".repeat(20);
const urlPassword = "hunter2" + "pass";
const envValue = "plain-looking-value-123";
const ctx7Key = "ctx7" + "sk-" + "Ab3_".repeat(6);
const ctx7Short = "ctx7" + "sk-short";

// [label, input text, secret fragment that must not survive, expected placeholder kind]
const cases = [
	["api key", `key is ${apiKey} ok`, apiKey, "api-key"],
	["aws key", `found ${awsKey} in logs`, awsKey, "aws-key"],
	["github classic token", ghClassic, ghClassic, "github-token"],
	["github fine-grained token", ghPat, ghPat, "github-token"],
	["slack token", slackToken, slackToken, "slack-token"],
	["google key", googleKey, googleKey, "google-key"],
	["jwt", `token: ${jwt}`, jwt, "jwt"],
	["private key block", pem, pemPayload, "private-key"],
	["bearer token", "Authorization: Bearer " + bearerToken, bearerToken, "token"],
	["url password", "postgres://dbuser:" + urlPassword + "@db.example.com/app", urlPassword, "password"],
	["env assignment", "OPENAI_API_KEY=" + envValue, envValue, "secret"],
	["env assignment with colon and quotes", "APP_SECRET: '" + envValue + "'", envValue, "secret"],
];

for (const [label, input, secret, kind] of cases) {
	test(`redact masks ${label}`, () => {
		const out = redact(input);
		assert.equal(out.text.includes(secret), false, "secret survived masking");
		assert.ok(out.text.includes(mark(kind)), `missing placeholder for ${kind}`);
		assert.ok(out.count >= 1, "count must report the mask");
		// redactText is redact() without the count.
		assert.equal(redactText(input), out.text);
	});
}

test("context credential detection shares the masking rules and is repeatable", () => {
	const note = "TOKEN usage: low\nSECRET handling: done\nAPI_KEY rotation: soon\n".repeat(40);
	assert.equal(hasContextCredential(note), false);
	for (const [label, input, , kind] of cases) {
		const expected = kind === "password" || kind === "secret";
		for (let i = 0; i < 2; i++) {
			assert.equal(hasContextCredential(note + input), expected, label);
		}
		assert.equal(redact(note + input).count, 1, label);
	}
});

const [header, , footer] = pem.split("\n");
const lowerHeader = header.replace("BEGIN ", "BEGIN rsa ");
const badEnd = `${header}\n${footer.replace("END ", "END A1 ")}\n${footer}`;
const maskedKey = mark("private-key");
for (const [label, input, expected, count] of [
	["BEGIN without END", `${header}\nbody`, `${header}\nbody`, 0],
	["END without BEGIN", footer, footer, 0],
	["lowercase header then a key", lowerHeader + pem, lowerHeader + maskedKey, 1],
	["two keys", `${pem} and ${pem}`, `${maskedKey} and ${maskedKey}`, 2],
	["nested BEGIN", `${header}\n${pem}\n${footer}`, `${maskedKey}\n${footer}`, 1],
	["invalid END then a valid END", badEnd, badEnd, 0],
	["key after an invalid END", `${badEnd}\n${pem}`, `${badEnd}\n${maskedKey}`, 1],
	["CRLF", pem.replaceAll("\n", "\r\n"), maskedKey, 1],
	["empty input", "", "", 0],
]) {
	test(`redact private keys: ${label}`, () => {
		assert.deepEqual(redact(input), { text: expected, count });
	});
}

test("standard private envelope labels are masked and public envelopes are preserved", () => {
	for (const [label, privateLabel] of [
		["PGP PRIVATE KEY BLOCK", true],
		["TSS2 PRIVATE KEY", true],
		["PGP PUBLIC KEY BLOCK", false],
		["CERTIFICATE", false],
	]) {
		const block = [`-----BEGIN ${label}-----`, "synthetic fixture only", `-----END ${label}-----`].join("\n");
		const input = `before\n${block}\nafter`;
		assert.deepEqual(redact(input), privateLabel ? { text: `before\n${maskedKey}\nafter`, count: 1 } : { text: input, count: 0 });
	}
});

test("redact handles 1 MiB of invalid BEGIN candidates before one tail", (t) => {
	const line = "-----BEGIN " + "x\n";
	const tail = "PRIVA" + "TE KEY-----";
	const input = "".padEnd(1024 * 1024 - tail.length, line) + tail;
	const start = performance.now();
	const result = redact(input);
	const ms = performance.now() - start;
	t.diagnostic(`1 MiB: ${ms.toFixed(1)} ms`);
	assert.deepEqual(result, { text: input, count: 0 });
	assert.ok(ms < 300, `expected under 300 ms, took ${ms.toFixed(1)} ms`);
});

test("redact handles 100 KB of overlapping JWT starts in linear time and masks the same spans", (t) => {
	const input = ("ey" + "Ja-").repeat(20_000);
	let best = Infinity;
	for (let i = 0; i < 3; i++) {
		const start = performance.now();
		assert.deepEqual(redact(input), { text: input, count: 0 });
		best = Math.min(best, performance.now() - start);
	}
	t.diagnostic(`100 KB: ${best.toFixed(1)} ms`);
	assert.ok(best < 50, `expected under 50 ms, took ${best.toFixed(1)} ms`);

	const seg = "k".repeat(10);
	const e = "ey" + "J";
	// A later start inside a failed first segment is skipped; one after the run still counts.
	const nested = `${e}ab-${e}${seg}.${seg}.${seg}`;
	assert.deepEqual(redact(`x ${nested} y`), { text: `x ${mark("jwt")} y`, count: 1 });
	assert.deepEqual(redact(`${e}ab.${e}${seg}.${seg}.${seg}`), { text: `${e}ab.${mark("jwt")}`, count: 1 });
	// A first segment under 10 characters or only two segments is not a JWT.
	for (const text of [`${e}abc.${seg}.${seg}`, `${e}${seg}.${seg}`, `a${e}${seg}.${seg}.${seg}`]) {
		assert.deepEqual(redact(text), { text, count: 0 }, text);
	}
	assert.deepEqual(redact(`${jwt} ${jwt}`), { text: `${mark("jwt")} ${mark("jwt")}`, count: 2 });
});

test("an env name ending in _FILE, _PATH, _DIR or _RE is not a secret by its name; its key-shaped value still is", () => {
	for (const text of [
		"OPENAI_API_KEY_FILE=/run/secrets/openai",
		"GH_TOKEN_PATH: /etc/gh/hosts.yml",
		"SECRET_DIR = /etc/app/secrets",
		"const TOKEN_RE = /[A-Za-z0-9]{40}/g;",
	]) {
		assert.deepEqual(redact(text), { text, count: 0 }, text);
		assert.equal(hasContextCredential(text), false, text);
	}
	for (const name of ["OPENAI_API_KEY", "API_KEY_FILES", "TOKEN_PATHNAME", "SECRET_DIRECTORY", "TOKEN_REF", "RE_TOKEN", "FILE_SECRET"]) {
		const text = `${name}=${envValue}`;
		assert.deepEqual(redact(text), { text: `${name}=${mark("secret")}`, count: 1 }, text);
	}
	// Under such a name only a value that starts like a path is left alone.
	for (const value of ["~/keys/openai.txt", "./keys/openai.txt", "../keys/openai.txt", "C:\\keys\\openai.txt", "D:/keys/openai.txt", "/run/secrets/openai", "/openai.key"]) {
		const text = `const API_KEY_FILE = "${value}`;
		assert.deepEqual(redact(text), { text, count: 0 }, text);
	}
	// Everything else under it is masked as before the exemption: a base64 key may start with `/`, `.` or `~`.
	for (const value of ["/9j4AAQSkZJRgABAQ", "/abcdefghij", "path.join(home,", ".Abc123xyz", "~~~~~~~~~~", "Z:abcdefgh"]) {
		const text = `const API_KEY_FILE = "${value}`;
		assert.deepEqual(redact(text), { text: `const API_KEY_FILE = "${mark("secret")}`, count: 1 }, text);
		assert.equal(hasContextCredential(text), true, text);
	}
	for (const name of ["DB_PASSWORD_FILE", "GH_TOKEN_PATH", "SECRET_DIR", "TOKEN_RE"]) {
		for (const join of ["=", ": ", " = '"]) {
			const text = `${name}${join}${envValue}`;
			assert.deepEqual(redact(text), { text: `${name}${join}${mark("secret")}`, count: 1 }, text);
			assert.equal(hasContextCredential(text), true, text);
		}
	}
	assert.deepEqual(redact(`OPENAI_API_KEY_FILE=${apiKey}`), { text: `OPENAI_API_KEY_FILE=${mark("api-key")}`, count: 1 });
	assert.deepEqual(redact(`GH_TOKEN_PATH: ${ghClassic}`), { text: `GH_TOKEN_PATH: ${mark("github-token")}`, count: 1 });
});

test("Scenario 12-4: redact masks a Context7-shaped key but leaves a short look-alike", () => {
	const out = redactText(`key ${ctx7Key} ok`);
	assert.equal(out.includes(ctx7Key), false, "Context7 key survived masking");
	assert.ok(out.includes(mark("api-key")), "missing api-key placeholder");
	assert.equal(redactText(ctx7Short), ctx7Short);
	assert.deepEqual(redact(ctx7Short), { text: ctx7Short, count: 0 });
});

test("redact counts every secret in a mixed text", () => {
	const out = redact(`${apiKey} and ${awsKey} and OPENAI_API_KEY=${envValue}`);
	assert.equal(out.count, 3);
	assert.equal(out.text.includes(apiKey), false);
	assert.equal(out.text.includes(awsKey), false);
	assert.equal(out.text.includes(envValue), false);
});

test("redact leaves ordinary code and short look-alikes untouched", () => {
	for (const text of [
		"const token = getToken(); // reads process.env",
		"password = short",
		"s" + "k-short",
		"AK" + "IA123",
		"ordinary prose with Bearer of bad news",
	]) {
		assert.deepEqual(redact(text), { text, count: 0 }, text);
	}
});

test("redact does not re-mask an already-masked env value", () => {
	const text = "OPENAI_API_KEY=" + mark("secret");
	assert.deepEqual(redact(text), { text, count: 0 });
});

test("redactDeep masks nested strings, array items, and object keys", () => {
	const input = {
		command: `grep -r ${awsKey} .`,
		headers: ["Authorization: Bearer " + bearerToken, "Accept: text/plain"],
		nested: { token: apiKey, chain: [{ inner: jwt }] },
		[ghClassic]: "value under a secret-shaped key",
	};
	const out = redactDeep(input);
	const flat = JSON.stringify(out);
	for (const secret of [awsKey, apiKey, jwt, ghClassic, bearerToken]) {
		assert.equal(flat.includes(secret), false, "secret survived redactDeep");
	}
	assert.equal(out.command, `grep -r ${mark("aws-key")} .`);
	assert.equal(out.headers[1], "Accept: text/plain");
	assert.equal(out.nested.chain[0].inner, mark("jwt"));
	assert.equal(out[mark("github-token")], "value under a secret-shaped key");
	// The input object is not rewritten in place.
	assert.equal(input.nested.token, apiKey);
	assert.equal(input[ghClassic], "value under a secret-shaped key");
});

test("redactDeep passes non-strings through unchanged", () => {
	for (const value of [0, 42, -1.5, true, false, null, undefined, Number.NaN, 10n]) {
		assert.ok(Object.is(redactDeep(value), value), String(value));
	}
	assert.equal(redactDeep("no secrets here"), "no secrets here");
	assert.deepEqual(redactDeep([1, "safe", null, [true]]), [1, "safe", null, [true]]);
	assert.deepEqual(redactDeep({}), {});
});

test("extension entry re-exports the shared redact with identical behaviour", () => {
	// Same function object: existing importers of xiegent-redact get the shared implementation.
	assert.equal(redactViaExtension, redact);
	const samples = cases.map((c) => c[1]).concat(["plain text", "OPENAI_API_KEY=" + mark("secret")]);
	for (const text of samples) {
		assert.deepEqual(redactViaExtension(text), redact(text), text.slice(0, 40));
	}
});

test("extension wiring still masks tool results and blocks placeholder write-back", () => {
	const handlers = {};
	xiegentRedact({ on: (name, fn) => (handlers[name] = fn) });
	assert.equal(typeof handlers.tool_result, "function");
	assert.equal(typeof handlers.tool_call, "function");

	const masked = handlers.tool_result({ content: [{ type: "text", text: `leak ${apiKey}` }, { type: "image", data: "x" }] });
	assert.equal(masked.content[0].text.includes(apiKey), false);
	assert.equal(masked.content[1].type, "image");
	assert.match(masked.content[2].text, /secret value\(s\) masked/);
	assert.equal(handlers.tool_result({ content: [{ type: "text", text: "nothing secret" }] }), undefined);

	const blocked = handlers.tool_call(
		{ toolName: "write", input: { path: "never-written.txt", content: "KEY=" + mark("secret") } },
		{ cwd: process.cwd() },
	);
	assert.equal(blocked.block, true);
	const allowed = handlers.tool_call({ toolName: "write", input: { path: "never-written.txt", content: "plain" } }, { cwd: process.cwd() });
	assert.equal(allowed, undefined);
});
