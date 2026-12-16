// The README language versions share one language-switch line, one benchmark layout, and the numbers in
// bench/harbor/records: the headline shadow-relay table (team.json) and the six-task table (pilot.json, team.json).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const LANG_LINE = "[English](README.md) | [한국어](README.ko.md) | [日本語](README.ja.md) | [简体中文](README.zh-cn.md)";
const FILES = ["README.md", "README.ko.md", "README.ja.md", "README.zh-cn.md"];
const WORDS = {
	"README.md": { pass: "pass", fail: "fail", min: "min", sec: " s", fewer: "× fewer", official: "official comparison", method: "How this was measured", same: "Same in both runs (7):", different: "Different (2):", modelsRow: "Models that responded", sep: ", ", picked: "each tool picked its models from its own settings.", responded: (x, e) => `Models that responded: xiegent — ${x}; ECC — ${e}.`, sixModels: (x, e) => `Models that responded across the six tasks: xiegent — ${x}; ECC — ${e}.`, claim: /sub-agents? Claude|sub-agent models|for sub-tasks/i, roles: "The instruction prefixes had the same structure but used different role names.", vague: /same instructions/i, below: "same task, same lead model (Claude Opus 5.5), same task instructions", install: "## Requirements", why: "## Why xiegent", noRuns: /one run|1 run|statistical|left out|invalid|held|prefix/i, allSame: /all (?:the )?conditions were (?:the )?same/i, agentTime: "agent time" },
	"README.ko.md": { pass: "통과", fail: "실패", min: "분", sec: "초", fewer: "배 적음", official: "공식 비교", method: "측정 방법", same: "두 실행에서 같았던 것(7개):", different: "달랐던 것(2개):", modelsRow: "응답한 모델", sep: "·", picked: "각 도구가 자기 설정으로 모델을 골랐습니다.", responded: (x, e) => `응답한 모델: xiegent는 ${x}, ECC는 ${e}입니다.`, sixModels: (x, e) => `여섯 과제에서 응답한 모델: xiegent는 ${x}, ECC는 ${e}입니다.`, claim: /하위 에이전트 (?:모델|Claude)|하위 작업에/, roles: "앞 문장의 구조는 같았지만 역할 이름은 달랐습니다.", vague: /같은 지시문/, below: "같은 과제·같은 리드 모델(Claude Opus 5.5)·같은 과제 지시문 원문", install: "## 준비물", why: "## 왜 xiegent", noRuns: /1회|통계적|뺐|무효|보류|앞부분/, allSame: /조건이 모두 같았/, agentTime: "에이전트 시간" },
	"README.ja.md": { pass: "合格", fail: "不合格", min: "分", sec: "秒", fewer: "倍少ない", official: "公式比較", method: "測定方法", same: "2つの実行で同じもの(7):", different: "違うもの(2):", modelsRow: "応答したモデル", sep: "、", picked: "それぞれのツールが自分の設定でモデルを選びました。", responded: (x, e) => `応答したモデル: xiegent は ${x}、ECC は ${e} です。`, sixModels: (x, e) => `6課題で応答したモデル: xiegent は ${x}、ECC は ${e} です。`, claim: /サブエージェント(?:のモデル| Claude)|サブタスクに/, roles: "前置きの文は同じ構造でしたが、役割名は異なりました。", vague: /同じ指示/, below: "同じ課題・同じリードモデル(Claude Opus 5.5)・同じ課題の指示文", install: "## 必要なもの", why: "## なぜ xiegent なのか", noRuns: /1回|統計的|除外|無効|保留|前置き/, allSame: /(?:すべて|全て)の条件が同じ/, agentTime: "エージェント時間" },
	"README.zh-cn.md": { pass: "通过", fail: "未通过", min: "分钟", sec: "秒", fewer: "倍更少", official: "官方对比", method: "测量方法", same: "两次运行中相同的条件（7项）：", different: "不同的条件（2项）：", modelsRow: "作出响应的模型", sep: "、", picked: "各工具按自己的设置选择模型。", responded: (x, e) => `作出响应的模型：xiegent 为 ${x}；ECC 为 ${e}。`, sixModels: (x, e) => `六个任务中作出响应的模型：xiegent 为 ${x}；ECC 为 ${e}。`, claim: /子智能体(?:模型| Claude)|子任务还/, roles: "指令前缀的句式相同，但角色名称不同。", vague: /相同指令/, below: "相同任务、相同主模型（Claude Opus 5.5）、相同的任务指令原文", install: "## 环境要求", why: "## 为什么选择 xiegent", noRuns: /1次|统计|排除|无效|搁置|前缀/, allSame: /所有条件(?:都)?(?:相同|一致)/, agentTime: "智能体用时" },
};
const ANCHOR = "how-this-was-measured";
const IMAGES = ["hero", "bench-shadow-relay", "bench-six-tasks"];
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8").replace(/\r\n/g, "\n");
const recordsOf = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, "bench", "harbor", "records", file), "utf8"));
// invalid and held records are install or login problems; the README says they are left out of the count
const records = [...recordsOf("pilot.json"), ...recordsOf("team.json")].filter((r) => r.outcome === "pass" || r.outcome === "fail");
const tasks = [...new Set(records.map((r) => r.task))];
const CELLS = ["pi-xiegent", "claude-ecc"];
const cell = (task, name) => {
	const found = records.filter((r) => r.task === task && r.cell === name);
	assert.equal(found.length, 1, `${task} ${name} has exactly one valid record`);
	return found[0];
};
const solved = (name) => tasks.filter((t) => cell(t, name).outcome === "pass").length;
// display names of the models_responded ids of one record, in record order
const shown = (r, sep) => r.models_responded.map((id) => {
	const m = id.split("/").pop();
	const c = /^claude-(\w+)-(\d+)-(\d+)$/.exec(m);
	if (c) return `Claude ${c[1][0].toUpperCase()}${c[1].slice(1)} ${c[2]}.${c[3]}`;
	const g = /^gpt-([\d.]+)-(\w+)$/.exec(m);
	if (g) return `GPT-${g[1]} ${g[2][0].toUpperCase()}${g[2].slice(1)}`;
	const d = /^deepseek-v([\d.]+)-flash-fast$/.exec(m);
	if (d) return `DeepSeek V${d[1]} Flash Fast`;
	if (m.startsWith("muse")) return "Muse";
	throw new Error(`unmapped model id ${id}`);
}).join(sep);
// models that responded in the valid records of one cell, over all six tasks (pilot.json, then team.json), first seen first
const sixShown = (name, sep) => shown({ models_responded: [...new Set(records.filter((r) => r.cell === name).flatMap((r) => r.models_responded ?? []))] }, sep);
// The result word is the cell's first word. includes() would read 不合格 as 合格 and 未通过 as 通过.
const leadWord = (c) => c.replace(/^\*+/, "").split(/[\s·(（]/)[0];

/** The `<details>` block whose summary is the method title (its text, summary included). */
const methodFold = (text, w) => {
	const summary = text.indexOf(`<summary>${w.method}</summary>`);
	assert.ok(summary > 0, `summary "${w.method}" present`);
	const start = text.lastIndexOf("<details", summary);
	assert.ok(text.slice(start - 60, start).includes(`<a id="${ANCHOR}"></a>`), `the fold is preceded by the #${ANCHOR} anchor`);
	return text.slice(start, text.indexOf("</details>", summary));
};

/** Table rows (as cell arrays) between the `<!-- name:start -->` and `<!-- name:end -->` markers, header and separator included. */
const benchRows = (text, name = "bench") => {
	const start = text.indexOf(`<!-- ${name}:start -->`);
	const end = text.indexOf(`<!-- ${name}:end -->`);
	assert.ok(start >= 0 && end > start, `${name} markers present and in order`);
	return text
		.slice(start, end)
		.split("\n")
		.filter((l) => l.startsWith("|"))
		.map((l) => l.split("|").slice(1, -1).map((c) => c.trim()));
};

test("every README language version starts with the same four-link language switch line", () => {
	for (const file of FILES) assert.equal(read(file).split("\n")[0], LANG_LINE, file);
	assert.notEqual("[English](README.md)", LANG_LINE, "positive control: a shortened line is not accepted");
});

test("README language versions have the same number of benchmark table rows (header, separator, one per task, total)", () => {
	assert.equal(tasks.length, 6, "six tasks: three pilot, three team");
	const counts = FILES.map((file) => benchRows(read(file)).length);
	assert.deepEqual(counts, FILES.map(() => tasks.length + 3), FILES.join(", "));
});

test("benchmark table rows match bench/harbor/records in every language", () => {
	assert.deepEqual([solved("pi-xiegent"), solved("claude-ecc")], [3, 2], "the totals the README headline states");
	for (const file of FILES) {
		const text = read(file);
		const rows = benchRows(text);
		const w = WORDS[file];
		tasks.forEach((task, i) => {
			const row = rows[2 + i];
			assert.ok(row[0].includes(task.split("/")[1]), `${file}: row ${i} is ${task}`);
			CELLS.forEach((name, col) => {
				const r = cell(task, name);
				const c = row[1 + col];
				assert.equal(leadWord(c), w[r.outcome], `${file}: ${task} ${name} outcome ${r.outcome} in "${c}"`);
				assert.ok(c.includes(`${Math.round(r.agent_seconds / 60)}${w.min === "min" ? " min" : w.min}`), `${file}: ${task} ${name} minutes in "${c}"`);
			});
		});
		const last = rows[rows.length - 1];
		CELLS.forEach((name, col) => assert.ok(last[1 + col].includes(`${solved(name)}/${tasks.length}`), `${file}: ${name} solved count in "${last[1 + col]}"`));
		assert.ok(text.includes("bench/harbor/records/"), `${file}: links the raw records`);
		assert.ok(text.split("\n").includes(`- ${w.sixModels(sixShown("pi-xiegent", w.sep), sixShown("claude-ecc", w.sep))}`), `${file}: the six-task limits list names the models that responded in each column, as built from pilot.json and team.json`);
	}
});

test("result words are compared as the cell's first word, so a failure is never read as a pass in any language", () => {
	for (const file of FILES) {
		const w = WORDS[file];
		assert.equal(leadWord(`${w.fail} · 18 ${w.min}`), w.fail, `${file}: a fail cell reads as fail`);
		assert.notEqual(leadWord(`${w.fail} · 18 ${w.min}`), w.pass, `${file}: a fail cell is not a pass`);
		assert.equal(leadWord(`**${w.pass} · 60 ${w.min}**`), w.pass, `${file}: a bold pass cell reads as pass`);
		assert.equal(leadWord(`${w.fail}(x) · 60 ${w.min}`), w.fail, `${file}: a fail cell with a bracketed note reads as fail`);
	}
	assert.ok("不合格 · 18分".includes("合格") && "未通过 · 18分钟".includes("通过"), "positive control: includes() cannot tell these apart, the first-word compare can");
});

// Headline: shadow-relay in team.json, both pass, both columns got a prefix sentence of the same structure. Token counts add the
// lead and sub-agent sessions for both columns. The xiegent cost_usd is the lead session only, so cost is not in the headline.
test("headline table matches the shadow-relay records in team.json in every language, one line below it links the method fold, and the fold keeps every condition", () => {
	const shadow = (name) => {
		const found = recordsOf("team.json").filter((r) => r.task === "terminal-bench/shadow-relay" && r.cell === name);
		assert.equal(found.length, 1, `team.json has one shadow-relay record for ${name}`);
		return found[0];
	};
	const xg = shadow("pi-xiegent");
	const ecc = shadow("claude-ecc");
	assert.deepEqual([xg.outcome, ecc.outcome], ["pass", "pass"], "both runs pass");
	assert.deepEqual([xg.usage_scope, ecc.usage_scope], ["lead+child", "lead+child"], "both count lead and sub-agent sessions");
	assert.deepEqual([xg.limit_seconds, ecc.limit_seconds], [7200, 7200]);
	assert.deepEqual(xg.models_responded, ["anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5-5", "muse-sdk/muse-wonder-full-1.0-contributor", "openai-codex-2/gpt-6.1-sol"]);
	assert.deepEqual(ecc.models_responded, ["claude-opus-5-5", "claude-sonnet-5-5"]);
	assert.ok(xg.agent_seconds > ecc.agent_seconds, "xiegent took longer: the README states both times without a ratio");
	const num = (n) => Math.round(n).toLocaleString("en-US");
	const ratio = (a, b) => (a / b).toFixed(1);
	const out = (r) => r.lead_usage.output + r.child_usage.output;
	assert.deepEqual([out(xg), out(ecc), xg.lead_usage.input, ecc.lead_usage.input], [81463, 381635, 1490609, 4061450], "the token counts the README headline states");
	assert.deepEqual([ratio(out(ecc), out(xg)), ratio(ecc.lead_usage.input, xg.lead_usage.input)], ["4.7", "2.7"], "the ratios the README headline states");
	for (const file of FILES) {
		const text = read(file);
		const w = WORDS[file];
		const rows = benchRows(text, "headline");
		assert.equal(rows.length, 7, `${file}: header, separator, result, output tokens, input tokens, time, models`);
		const [, , result, output, input, time, models] = rows;
		assert.deepEqual([leadWord(result[1]), leadWord(result[2])], [w.pass, w.pass], `${file}: both pass in "${result}"`);
		assert.ok(output[1].includes(`**${num(out(xg))}**`) && output[1].includes(`${ratio(out(ecc), out(xg))}${w.fewer}`), `${file}: xiegent output tokens in "${output[1]}"`);
		assert.equal(output[2], num(out(ecc)), `${file}: ECC output tokens`);
		assert.ok(input[1].includes(`**${num(xg.lead_usage.input)}**`) && input[1].includes(`${ratio(ecc.lead_usage.input, xg.lead_usage.input)}${w.fewer}`), `${file}: xiegent input tokens in "${input[1]}"`);
		assert.equal(input[2], num(ecc.lead_usage.input), `${file}: ECC input tokens`);
		assert.equal(time[1], `${num(xg.agent_seconds)}${w.sec}`, `${file}: xiegent time, plain, no ratio`);
		assert.equal(time[2], `${num(ecc.agent_seconds)}${w.sec}`, `${file}: ECC time`);
		// models_responded covers the whole run, so the table names it as responded models and never splits lead from sub-agents
		assert.equal(models[0], w.modelsRow, `${file}: models row name`);
		assert.equal(models[1], shown(xg, w.sep), `${file}: xiegent responded models in "${models[1]}"`);
		assert.equal(models[2], shown(ecc, w.sep), `${file}: ECC responded models in "${models[2]}"`);
		assert.ok(!w.claim.test(text), `${file}: no sentence assigns a model list to the sub-agents: ${w.claim.exec(text)?.[0]}`);
		assert.ok(!text.includes("team-pi-prefix") && !/\$0\.85|\b232\s?(?:s|초|秒)/.test(text), `${file}: the earlier 232 s run is not mentioned`);
		// right below the table: one <sub> line (same task and lead model) that links the method fold
		const below = text.slice(text.indexOf("<!-- headline:end -->") + "<!-- headline:end -->".length).split("\n").find((l) => l.trim());
		assert.ok(below?.startsWith("<sub>") && below.endsWith("</sub>"), `${file}: one <sub> line right below the headline table`);
		assert.ok(below.includes(w.below) && below.includes(`[${w.method}](#${ANCHOR})`), `${file}: the line names the shared task and lead model and links the method fold: ${below}`);
		assert.ok(!w.vague.test(below), `${file}: the line says the task instructions were the same, not that all instructions were: ${below}`);
		assert.ok(below.length < 170, `${file}: the line stays short`);
		// the fold the link points at keeps every condition: same ones, the different instruction prefix, versions, cost basis, raw data
		const fold = methodFold(text, w);
		const tokens = [xg.lead_usage.output, xg.child_usage.output, ecc.lead_usage.output, ecc.child_usage.output].map(num);
		// the prefix differs in role names, so it is listed under Different; the counts in the two headings match their lists
		const listLen = (marker) => {
			const lines = fold.split("\n");
			const from = lines.findIndex((l) => l.includes(marker)) + 1;
			let n = 0;
			while (from > 0 && lines[from + n]?.startsWith("- ")) n++;
			return n;
		};
		for (const marker of [w.same, w.different]) assert.equal(listLen(marker), Number(/[(（](\d+)/.exec(marker)[1]), `${file}: "${marker}" counts its list`);
		assert.ok(fold.indexOf(w.roles) > fold.indexOf(w.different) && fold.indexOf(w.picked) > fold.indexOf(w.different), `${file}: the role-name difference and the model choice are both listed under Different`);
		assert.ok(fold.includes(w.responded(shown(xg, w.sep), shown(ecc, w.sep))), `${file}: the fold states which models responded in each run`);
		assert.ok(!w.claim.test(fold), `${file}: the fold does not assign a model list to the sub-agents`);
		for (const needle of [w.different, w.same, w.picked, w.roles, "bench/harbor/records/team.json", "bench/harbor/bench_common.py", "TEAM_PREFIXES", ...tokens, `$${xg.cost_usd.toFixed(2)}`, `$${ecc.cost_usd.toFixed(2)}`, "docs/specs/2026-11-13-ecc-vs-xiegent-bench-design.md", w.official, xg.started_at.slice(0, 10), num(xg.limit_seconds), "reasoning_effort", "xhigh", xg.versions.xiegent.slice(0, 7), `pi ${xg.versions.pi}`, `Claude Code ${ecc.versions.claude}`, xg.versions.harbor.slice(0, 7), "team.json", "pilot.json", "bench/harbor/records/"]) {
			assert.ok(fold.includes(needle), `${file}: method fold has "${needle}"`);
		}
		assert.ok(!w.allSame.test(text), `${file}: never says all conditions were the same`);
	}
	assert.ok(WORDS["README.md"].claim.test("models for sub-tasks") && WORDS["README.ko.md"].claim.test("하위 작업에 DeepSeek") && WORDS["README.ja.md"].claim.test("サブタスクに DeepSeek") && WORDS["README.zh-cn.md"].claim.test("xiegent 的子任务还用了"), "positive control: the patterns catch the sub-task model claim");
	assert.ok(WORDS["README.md"].claim.test("sub-agents Claude Sonnet 5.5") && WORDS["README.ko.md"].claim.test("하위 에이전트 모델:") && WORDS["README.ja.md"].claim.test("サブエージェントのモデル:") && WORDS["README.zh-cn.md"].claim.test("子智能体模型："), "positive control: the patterns catch the sub-agent model claim");
	assert.ok(WORDS["README.md"].vague.test("same instructions") && WORDS["README.ko.md"].vague.test("같은 지시문") && WORDS["README.ja.md"].vague.test("同じ指示") && WORDS["README.zh-cn.md"].vague.test("相同指令"), "positive control: the patterns catch the earlier vague wording");
	assert.ok(WORDS["README.md"].allSame.test("All conditions were the same") && WORDS["README.ko.md"].allSame.test("조건이 모두 같았다") && WORDS["README.ja.md"].allSame.test("すべての条件が同じでした") && WORDS["README.zh-cn.md"].allSame.test("所有条件都相同"), "positive control: the patterns catch the banned sentence");
});

test("first screen (language line to the install section) shows numbers and benefits only: no run count, no statistics caveat, no exclusion note", () => {
	for (const file of FILES) {
		const w = WORDS[file];
		const text = read(file);
		const screen = text.slice(0, text.indexOf(w.install)).replace(/<details[\s\S]*?<\/details>/g, "");
		assert.ok(screen.includes("<!-- headline:start -->") && screen.includes("bench-shadow-relay.png"), `${file}: the first screen has the headline table and its picture`);
		assert.ok(!w.noRuns.test(screen), `${file}: first screen says ${w.noRuns.exec(screen)?.[0]}`);
		assert.ok(w.noRuns.test(methodFold(text, w)), `${file}: positive control, the method fold keeps those facts`);
		const why = screen.slice(screen.indexOf(w.why));
		const items = why.split("\n").filter((l) => /^- \*\*[^*]+\*\*/.test(l));
		assert.ok(items.length >= 4 && items.length <= 6, `${file}: 4 to 6 Why items, got ${items.length}`);
	}
});

test("the shadow-relay and six-task pictures carry no run count and the six-task alt text names only what the picture shows", () => {
	const bad = /one run|1 run|1 attempt|attempt each|statistical|1회/i;
	assert.ok(bad.test("One run each") && bad.test("1 attempt per task"), "positive control: the pattern catches bad input");
	for (const name of ["bench-shadow-relay", "bench-six-tasks"]) assert.ok(!bad.test(read(`docs/images/src/${name}.html`)), `${name}.html`);
	const shadowHtml = read("docs/images/src/bench-shadow-relay.html").replaceAll("&middot;", "\u00b7");
	assert.ok(shadowHtml.includes("same task, same lead model Claude Opus 5.5 \u00b7 method and raw data in the README"), "the one-line condition text");
	const team = recordsOf("team.json").filter((r) => r.task === "terminal-bench/shadow-relay");
	const [xg, ecc] = ["pi-xiegent", "claude-ecc"].map((name) => team.find((r) => r.cell === name));
	const num = (n) => Math.round(n).toLocaleString("en-US");
	for (const text of [num(xg.lead_usage.output + xg.child_usage.output), num(ecc.lead_usage.output + ecc.child_usage.output), num(xg.lead_usage.input), num(ecc.lead_usage.input), "4.7&times; fewer", "2.7&times; fewer", `Agent time: ${num(xg.agent_seconds)} s vs ${num(ecc.agent_seconds)} s. Both passed.`]) {
		assert.ok(shadowHtml.includes(text), `bench-shadow-relay.html shows "${text}"`);
	}
	assert.ok(!/\b232\b|0\.85|3\.68|\$\s?\d/.test(shadowHtml), "bench-shadow-relay.html has no cost figure and no number of the earlier 232 s run");
	for (const file of FILES) {
		const alt = new RegExp(`alt="([^"]*)"[^>]*>`).exec(read(file).split("\n").find((l) => l.includes("bench-six-tasks.png")))?.[1];
		assert.ok(alt && alt.includes("3/6") && alt.includes("2/6"), `${file}: six-task alt text states the totals`);
		assert.ok(!alt.toLowerCase().includes(WORDS[file].agentTime), `${file}: the six-task picture has no agent time, its alt text must not say so: ${alt}`);
	}
});

test("English README keeps the review markers `[막음]` and `[Nit]` as written and explains them in English", () => {
	const text = read("README.md");
	assert.ok(text.includes("`[막음]`") && text.includes("`[Nit]`"), "both real markers appear");
	assert.ok(!text.includes("[Block]"), "the marker is not translated");
	assert.ok(/`\[막음\]`[^.]*blocking/.test(text), "the English text says what the marker means");
	assert.ok(read("README.ko.md").includes("`[막음]`"), "positive control: the Korean README has it too");
});

// The xiegent cost_usd is the lead session only and the ECC cost_usd is a total, so neither the headline table nor the six-task
// table shows a cost; the method fold names the reason.
test("READMEs and image sources carry no hype word, and the headline table, the six-task table and their images carry no cost figure", () => {
	const cost = /\$\s?\d/;
	const hype = /revolutionary|blazing|next-gen|cutting-edge|game-chang|혁명적|초고속|차세대/i;
	assert.ok(cost.test("$7.50") && hype.test("Blazing fast"), "positive control: the patterns catch bad input");
	const files = [...FILES, ...IMAGES.map((n) => `docs/images/src/${n}.html`)];
	for (const file of files) assert.ok(!hype.test(read(file)), `${file} has no hype word`);
	for (const file of FILES) {
		const text = read(file);
		const six = text.slice(text.indexOf("<!-- bench:start -->"), text.indexOf("<!-- bench:end -->"));
		assert.ok(six.includes("|") && !cost.test(six), `${file}: the six-task table has no dollar amount`);
		const headline = text.slice(text.indexOf("<!-- headline:start -->"), text.indexOf("<!-- headline:end -->"));
		assert.ok(headline.includes("|") && !cost.test(headline), `${file}: the headline table has no dollar amount`);
		assert.ok(cost.test(methodFold(text, WORDS[file])), `${file}: positive control, the method fold names the cost basis with amounts`);
	}
	assert.ok(!cost.test(read("docs/images/src/bench-six-tasks.html")) && !cost.test(read("docs/images/src/bench-shadow-relay.html")), "the two benchmark pictures have no dollar amount");
});

test("README images are repo PNGs (or shields.io badges) rendered from single-file HTML sources without external resources or decoration", () => {
	const bad = /<script|<link|<iframe|<img|\bsrc\s*=|\bhref\s*=|@import|@font-face|url\(|gradient|box-shadow|text-shadow|backdrop-filter|filter\s*:|\bon[a-z]+\s*=|\p{Extended_Pictographic}/iu;
	assert.ok(bad.test("<style>a{background:linear-gradient(red,blue)}</style>") && bad.test('<img src="https://x.test/a.png">'), "positive control: the pattern catches bad input");
	for (const file of FILES) {
		const text = read(file);
		for (const m of text.matchAll(/(?:src="|!\[[^\]]*\]\()([^")\s]+)/g)) {
			assert.ok(/^https:\/\/img\.shields\.io\//.test(m[1]) || /^https:\/\/github\.com\/inhyoe\/xiegent-pi\/actions\/workflows\/[\w-]+\.yml\/badge\.svg$/.test(m[1]) || /^docs\/images\/[\w-]+\.png$/.test(m[1]), `${file}: image ${m[1]}`);
		}
		for (const name of IMAGES) assert.ok(text.includes(`docs/images/${name}.png`), `${file} shows ${name}.png`);
	}
	for (const name of IMAGES) {
		const html = read(`docs/images/src/${name}.html`);
		assert.ok(!bad.test(html), `${name}.html has no external resource, script or decoration`);
		const png = fs.readFileSync(path.join(ROOT, "docs", "images", `${name}.png`));
		assert.equal(png.subarray(1, 4).toString("latin1"), "PNG", `${name}.png is a PNG`);
		assert.equal(png.readUInt32BE(16), 2400, `${name}.png is rendered 1200 px wide at device scale 2`);
		const css = Number(/body\{[^}]*?\bheight:(\d+)px/.exec(html)?.[1]);
		assert.equal(png.readUInt32BE(20), css * 2, `${name}.png height is twice the ${css} px page height in ${name}.html`);
	}
});
