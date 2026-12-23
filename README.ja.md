[English](README.md) | [한국어](README.ko.md) | [日本語](README.ja.md) | [简体中文](README.zh-cn.md)

<h1 align="center"><img src="docs/images/hero.png" alt="Xiegent" width="900"></h1>

<p align="center">pi 用の拡張機能バンドルです。やりたいことを頼むだけで、エージェントが計画、委任、レビュー、コミットまで自分で進めます。覚えるコマンドはありません。</p>

<p align="center">
<a href="https://github.com/inhyoe/xiegent-pi/actions/workflows/test.yml"><img src="https://github.com/inhyoe/xiegent-pi/actions/workflows/test.yml/badge.svg" alt="テスト"></a>
<a href="https://github.com/inhyoe/xiegent-pi/actions/workflows/codeql.yml"><img src="https://github.com/inhyoe/xiegent-pi/actions/workflows/codeql.yml/badge.svg" alt="CodeQL"></a>
<a href="NOTICE.md"><img src="https://img.shields.io/badge/license-Apache--2.0_%2B_SUL--1.0_parts-blue" alt="ライセンス: Apache-2.0 + 一部 SUL-1.0"></a>
<a href="package.json"><img src="https://img.shields.io/badge/node-%3E%3D22.19-brightgreen" alt="Node.js 22.19 以上"></a>
</p>

<p align="center"><a href="#install-new-machine">インストール</a> · <a href="#benchmarks">ベンチマーク</a> · <a href="docs/features.md">ドキュメント</a></p>

<a id="benchmarks"></a>
## ベンチマーク

### Terminal-Bench 4.0 shadow-relay

<!-- headline:start -->
| shadow-relay | pi + xiegent | Claude Code + ECC |
|---|---|---|
| 結果 | 合格 | 合格 |
| 出力トークン(リード + サブエージェント) | **81,463** <sub>4.7倍少ない</sub> | 381,635 |
| リードセッションの入力トークン(キャッシュ込み) | **1,490,609** <sub>2.7倍少ない</sub> | 4,061,450 |
| エージェント時間 | 1,644秒 | 1,475秒 |
| 応答したモデル | Claude Opus 5.5、Claude Sonnet 5.5、Muse、GPT-6.1 Sol | Claude Opus 5.5、Claude Sonnet 5.5 |
<!-- headline:end -->

<sub>Terminal-Bench 4.0 shadow-relay、同じ課題・同じリードモデル(Claude Opus 5.5)・同じ課題の指示文。[測定方法](#how-this-was-measured)</sub>

<p align="center"><img src="docs/images/bench-shadow-relay.png" alt="Terminal-Bench 4.0 shadow-relay の出力トークンとリードセッションの入力トークン: pi + xiegent 81,463 と 1,490,609、Claude Code + ECC 381,635 と 4,061,450。エージェント時間は 1,644秒と 1,475秒で、どちらも合格" width="900"></p>

<a id="how-this-was-measured"></a>
<details>
<summary>測定方法</summary>

**上の shadow-relay の実行。** Terminal-Bench 4.0 `shadow-relay` で、両方の列が合格しました。下の公式比較の shadow-relay の行と同じ実行です。

2つの実行で同じもの(7):
- 課題: Terminal-Bench 4.0 `shadow-relay`
- リードモデル: Claude Opus 5.5
- 思考レベル: `reasoning_effort` xhigh
- ハーネス: harbor `feea734`
- 制限時間: 7,200秒
- 課題の指示文とコンテナのリソース
- 実行日: 2026-11-13

違うもの(2):
- 指示文の前置き: 前置きの文は同じ構造でしたが、役割名は異なりました。どちらも課題の指示文の前に置いた1文で、計画、テスト優先の実装、レビューの役割を使うよう伝えています。2つの前置きの原文はデータファイルの `prefixes` にあります。
- モデル: それぞれのツールが自分の設定でモデルを選びました。応答したモデル: xiegent は Claude Opus 5.5、Claude Sonnet 5.5、Muse、GPT-6.1 Sol、ECC は Claude Opus 5.5、Claude Sonnet 5.5 です。

バージョン: xiegent `b1776e1`、pi 1.5.2、Claude Code 2.1.323。

トークンの集計: 出力トークンは、リードとサブエージェントのセッションを足した値です(xiegent 27,177 + 54,286、ECC 130,106 + 251,529)。入力トークンは、どちらの実行も harbor `AgentContext` のリードセッションの値で、キャッシュを含みます。

最初の表にコストがない理由: この実行の xiegent の `cost_usd` は harbor がリードの pi セッションだけから読み取った値で、サブエージェントの呼び出しが含まれません。ECC の値は合計なので、基準が違います。

元データ: [`docs/benchmarks/terminal-bench-2026-11-13.json`](docs/benchmarks/terminal-bench-2026-11-13.json) にある `pi-xiegent` と `claude-ecc` の shadow-relay の項目。

**公式比較: 6課題。** リードモデルは同じ(Claude Opus 5.5)、Terminal-Bench 4.0 の6課題で、課題と列ごとに1回の実行です。

<p align="center"><img src="docs/images/bench-six-tasks.png" alt="Terminal-Bench 4.0 の6課題の合格・不合格と、グループごとの制限時間。pi + xiegent 3/6、Claude Code + ECC 2/6" width="900"></p>

<!-- bench:start -->
| 課題 | pi + xiegent | Claude Code + ECC |
|---|---|---|
| heat-pump-warranty | 不合格 · 18分 | 不合格 · 24分 |
| biped-contact-dynamics | **合格 · 60分** | 不合格(時間切れ) · 60分 |
| freecad-impeller | 不合格 · 10分 | 不合格 · 30分 |
| shadow-relay | 合格 · 27分 | 合格 · 25分 |
| intrastat-meldung | 合格 · 30分 | 合格 · 37分 |
| atrx-vep-crispr | 不合格 · 17分 | 不合格 · 19分 |
| **合格数** | **3/6** | **2/6** |
<!-- bench:end -->

制限事項と読み方:
- 6課題で各1回の実行のため、統計的な結果ではありません。
- 最初の3課題(パイロット)の制限時間は3,600秒、残りの3課題は7,200秒でした。インストールやログインの問題で無効または保留とした記録は、集計から除外しています。
- 6課題で応答したモデル: xiegent は Claude Opus 5.5、DeepSeek V4.1 Flash Fast、Claude Sonnet 5.5、Muse、GPT-6.1 Sol、ECC は Claude Opus 5.5、Claude Sonnet 5.5 です。
- コストはこの表では比較しません。xiegent の `cost_usd` は harbor がリードの pi セッションだけから読み取った値で、ECC の値は Claude Code の合計です。基準が違います。
- どちらの列もリードモデルは Claude Opus 5.5、xiegent のコミットは `b1776e1`、実行日は 2026-11-13 です。元データは [`docs/benchmarks/terminal-bench-2026-11-13.json`](docs/benchmarks/terminal-bench-2026-11-13.json) にあります。

</details>

## なぜ xiegent なのか

- **頼めば計画から書く。** 計画を頼むと、編集より先に計画が出ます。大きな設計は `planner` が担当します。
- **役割ごとに任せる。** 設計、実装、レビュー、調査をサブエージェントに分け、それぞれ役割に割り当てたモデルで動かします。1つが失敗したら別のモデルでやり直します。
- **コミットの前にレビューする。** レビュアーが変更を確認するまで、コミット、マージ、チェリーピックはブロックされます。レビューは別のモデルファミリーにも頼めます(`impl_model`)。
- **危険なコマンドを止める。** force push と、インストール済みのコピーを直接編集することはブロックします。
- **訂正を覚える。** 学んだことと、あなたが訂正したことをメモリに保存し、似た状況になったら思い出します。
- **`/clarify` で先に聞き、秘密を隠す。** `/clarify <依頼>` は先にリポジトリを読み、元に戻しにくい選択や結果を変える選択だけを聞きます。ツール出力の中の秘密情報はマスクします。

## 必要なもの

- 公式の pi(既定)。Pi-Bolt は、インストール時に `PI=pi-bolt` を付けた場合だけ使います。
- Node.js 22.19.0 以上、git
- Windows: Git for Windows(Git Bash を含む)。設定ファイルはシンボリックリンクで置くため、開発者モード(設定 > システム > 開発者向け)をオンにするか、PowerShell を管理者として開きます。
- モデルのサブスクリプションが少なくとも1つ。下の表のプロバイダーをすべて契約する必要はありません('サブスクリプションが少ない場合'を参照)。

<a id="install-new-machine"></a>
## インストール(新しいマシン)

初めてインストールするとき、ターミナルで **English / 한국어** のどちらかを選びます。すでにインストール済みの場合や対話型のターミナルがない場合は保存済みの言語を使い、保存値がなければ韓国語で始めます。アップデートのときはもう一度尋ねません。

- インストールの言語を先に決めるには、macOS と Linux では下のコマンドの `| bash` を `| XIEGENT_LANGUAGE=ko bash` に置き換えます。Windows ではその PowerShell ウィンドウで先に `$env:XIEGENT_LANGUAGE = 'ko'` を実行します。英語は `en` です。この変数を設定したまま再インストールすると、保存済みの言語より優先されます。
- インストール後は pi で `/xiegent-language en` または `/xiegent-language ko` を実行し、**新しいセッション**を開きます。実行中のセッションの言語は変わりません。特定の回答や文書だけを別の言語で頼んでも、既定値は変わりません。
- 個人設定は `PI_CODING_AGENT_DIR`(既定 `~/.pi/agent`)の下の `xiegent-ui.json` に保存します。形式が壊れているファイルやリンクになっているファイルは上書きしません。元のファイルを保管し、パスとファイル形式を確かめてからもう一度試してください。元の言語に戻すには、同じコマンドで以前の値を指定します。
- 選ぶのはユーザー向けの画面と回答の言語だけです。エージェント間の指示は英語のままで、コマンド、パス、ツールの出力、引用の原文は翻訳しません。既存の個人の指示と言語が衝突する場合は、その指示を自分で確かめてください。

### 1. macOS と Linux

```bash
curl -fsSL https://raw.githubusercontent.com/inhyoe/xiegent-pi/main/scripts/get.sh | bash
```

### 2. Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/inhyoe/xiegent-pi/main/scripts/get.ps1 | iex
```

### 3. AI に任せる

使っている AI エージェントに、次の1文を貼り付けます。

```text
Install xiegent-pi by following https://raw.githubusercontent.com/inhyoe/xiegent-pi/main/docs/install-for-agents.md
```

### 4. アップデート

同じコマンドをもう一度実行します。インストールフォルダーにコミットしていない変更がある場合や、fast-forward できない場合は、何も削除せず、スクリプトが理由を表示して停止します。

上のコマンドはリポジトリを `~/xiegent-pi` に clone し、`install.sh` を実行します。`pi` がない場合、Pi-Bolt があってもスクリプトは Pi-Bolt をインストールせず、公式 pi のインストール方法を案内して停止します。

<details>
<summary>環境変数と install.sh がすること</summary>

すべて任意です。
- `XIEGENT_DIR`: インストールフォルダー(既定は `~/xiegent-pi`)
- `XIEGENT_REF`: 取得するブランチまたはタグ(既定は `main`)
- `PI`: 使う実行ファイル(既定は `pi`。Pi-Bolt を使うなら `PI=pi-bolt`)
- `XIEGENT_PRIVATE_REPO`: あなたのプライベートリポジトリ(`account/repo` または URL)。`~/.xiegent/memory` がないときだけ取得し、メモリと個人設定(文体、モデルの割り当て、個人パッケージ、外部スキル、MCP)を持ってきます。`/xiegent-setup` がインストール後に同じことを聞いて実行するので、この変数は互換性のために残した手動の方法です。

macOS と Linux では `bash` の前に渡します。例: `curl -fsSL <url> | XIEGENT_PRIVATE_REPO=<account>/<repo> bash`。Windows では先に `$env:XIEGENT_PRIVATE_REPO = '<account>/<repo>'` を実行します。

`install.sh` は次のことをします。
- `config/xiegent-task.json`(役割とモデルの対応)、`config/xiegent-memory.json`、`config/xiegent-clarify.json`、`config/APPEND_SYSTEM.md` を `~/.pi/agent` にリンクします。
- 例の `models.json` を、まだ無いときだけコピーします。
- `config/packages.json` に並んだ pi パッケージ(`npm:pi-ask-user` など)をインストールします。
- このリポジトリを pi パッケージとして登録します。
- `~/.xiegent/memory/overlay` があれば、個人設定を公開設定の上に重ねます。

CI は Linux、macOS、Windows で、隔離したインストールのスモークチェックを実行します。

</details>

### インストール後

1. 下の表を見て、持っているサブスクリプションにログインします。ChatGPT のサブスクリプション(Codex)なら、pi で `/login openai-codex` を実行します。
2. pi を再起動するか `/reload` を実行してから、`/xiegent-setup` を実行します(`/skill:xiegent-setup` と入力しても同じ流れです)。次の順に聞かれます。
   1. 診断: インストールの状態を確認します。
   2. プライベートリポジトリ: `~/.xiegent/memory` がないときだけ、`Do you have a private repository?` と聞きます。ある場合は GitHub の `account/repo` だけを受け取り、gh のログインで取得します。トークンは聞きません。
   3. モデルの推薦: ログイン済みのサブスクリプション向けに役割とモデルの表を示し、承認すると差分だけを `~/.pi/agent/role-model-table.json` に保存します。
   4. 追加スキル: `Install extra skills?` のチェックリストから選んだものだけをインストールします(9つのスキルと Telegram バンドル)。`impeccable` は外部エンジンをダウンロードし、使用 ping を送るため、選ぶ前に説明します。

| プロバイダー | 用途 | 設定 |
|---|---|---|
| `anthropic` | planner·backend·reviewer·debugger·security-reviewer·frontend·designer、および frontend·designer 以外の9個の役割のフォールバック(Sonnet 5.6·Opus 5.6) | pi で `/login` |
| `commandcode` | explore·librarian·devops·qa(DeepSeek V4.1 Flash Fast)、メモリの振り返りと整理、Jev の分類(作業の難易度と軽い依頼の検出) | pi で `/login`。ない場合、役割は `fallback`(Sonnet 5.6)を使い、Jev は OpenCode Zen の無料モデル、その次に Vercel AI Gateway へ移ります |

この表の役割は `config/xiegent-task.json` の既定値です。ログイン済みのサブスクリプションで各役割が実際に使うモデルは、「役割ごとのモデル」にあります。

サブスクリプションが少ない場合は、次の2つから選べます。
- そのままにする。ログインしていないプロバイダーのモデルが失敗すると、その役割の `fallback` リストの次のモデルが引き継ぎます。
- 役割をログイン済みのものに合わせる。`/xiegent-setup` のモデル推薦の手順(ログインを変えた後は `/xiegent-recommend-models`)が、ログイン済みのモデルを選びます。手で設定するなら、差分だけを `~/.pi/agent/role-model-table.json` に(必要なら `~/.pi/agent/xiegent-task.json` にも)入れます。インストールは `xiegent-task.json` を同梱のファイルにリンクするため、リンク先の `config/xiegent-task.json` を直接編集するとアップデートが止まります。リンクを外し、変えるキーだけを持つ新しいファイルに置き換えてから編集します([詳細](skills/xiegent-setup/SKILL.md))。`model` を空にすると、現在のセッションのモデルと思考設定を引き継ぎます。

<details>
<summary>Google AI Ultra (Gemini 4)</summary>

個人の Google AI Ultra サブスクリプションで Gemini 4(Hydrogen、Neon、Carbon)を使うには、公式 pi 1.9.0 以上で `/login google-ai-ultra` を実行します。Google が許可したアプリの一覧に Pi はあり、Pi-Bolt はありません([一覧](https://aistudio.google.com/docs/google-ai-plan-in-other-apps)、2027-01-09 までは試験実施)。Pi-Bolt は、Google が許可した Pi-Bolt 専用の OAuth クライアントができるまでこのログインを使えません([issue #381](https://github.com/opensec-git/Pi-Bolt/issues/381)、2026-12-16 時点でオープン)。以前このログインを Pi-Bolt へ移そうとした [PR #380](https://github.com/opensec-git/Pi-Bolt/pull/380) は、2026-12-10 にマージされずに閉じられました。それまでは公式 pi をお勧めします。pi のログイン情報を Pi-Bolt で使うと、Google のポリシーによりこの機能へのアクセスが永久にブロックされるかもしれません。

</details>

## 最初の依頼

pi にいつものように話しかけます。例: `Summarize this repository's structure in one paragraph`

- 先に決めておきたいことがあれば、依頼の前に `/clarify` を付けます。元に戻しにくい選択や結果を変える選択だけを聞きます。
- 編集の前に計画を見たいときは、先に計画を頼みます。
- サブエージェントが動いている間、入力欄の下にそれぞれ1行の進捗が表示されます。入力欄が空のときに `↓` を押すと、エージェント一覧が開きます。
- 作業が終わると、OS の通知が届きます。

## スイッチ

<details>
<summary>機能をオフにする環境変数</summary>

| オフにするもの | 環境変数 |
|---|---|
| 作業完了時や質問時の OS 通知 | `XIEGENT_NOTIFY=off` |
| 訂正後の振り返りの強制保存を有効にする(既定は無効) | `XIEGENT_RETRO=on`、または `~/.pi/agent/xiegent-retro.json` の `"enabled": true`(空でない `XIEGENT_RETRO` が優先されます) |
| タスクごとの自動レビューをオンにする(既定はオフ) | `XIEGENT_AUTO_REVIEW=on` |
| レビューなしのコミット、マージ、チェリーピック、devops への委任を止める終了時レビューのゲート | `XIEGENT_END_REVIEW=off` |
| 返信の言語と、連続した権限の質問の修正 | `XIEGENT_REPLYCHECK=off` |
| 3 階層ルール(Orca ウィンドウのリード(モード B)だけが受け取ります): Orca の `claude` と `antigravity` ワーカーの配置、`config/three-tier.md`。T2 の `claude` ワーカーが従う役割ファイル(`~/.claude/agents/<role>.md`)は Xiegent-Agy プラグインが作り、Xiegent-Pi は読むだけです。Xiegent-Pi だけをインストールした場合これらのファイルはなく、すべての役割が T1(`task`)として動きます | `XIEGENT_THREE_TIER=off` |
| agy(`antigravity`)ワーカーの指示書の長さチェック(800 UTF-16 ユニットを超える `--spec-file` は短い指示書と全文ファイルに置き換えられ、長いインラインの `--spec` はブロックされます) | `XIEGENT_AGY_SPEC=off` |
| セッションの会話や資料からの Wiki(ai-docs)自動更新 | `XIEGENT_WIKI=off` |

環境変数は pi を起動する前に設定します。macOS と Linux ではシェルの設定ファイルに `export XIEGENT_NOTIFY=off` を書き、Windows では `setx XIEGENT_NOTIFY off` を実行してから、pi を再起動します。ほかの機能をオフにする方法は [docs/features.md](docs/features.md) にあります。

</details>

## 自動ですること

- 作業を分けてサブエージェント(設計、実装、レビュー、調査)に渡し、失敗したら別のモデルでやり直します。
- 実装タスクに確認コマンド(`checks`)を付けると、子が終わったときにハーネス自身が許可リストにあるコマンドを実行し、完了通知に `checks: PASS/FAIL` を入れます。
- `XIEGENT_AUTO_REVIEW=on` のときだけ(既定はオフ)、`backend`/`frontend` の作業(決定的な `checks` に通った後)と `planner` の作業(設計文書)を、別の会社の2人のレビュアー(A と B)が編集なしで並列にレビューします(既定の表のレビュアーは Opus、Astra、Neon で、実装したモデルは外れ、B は実装したモデルとも別の会社に限ります。B がいなければ A だけでレビューし、1人も残らなければレビューできなかったことをリードに知らせます)。`[Nit]`(軽微でブロックしない指摘)の指摘は完了通知にだけ残ります。統合した `[막음]` の指摘(ブロックする指摘を示す印で、表記は韓国語のままです)だけを A が直し、`checks` と、該当する指摘と変更行についての B の再確認を最大 2 回通し、リードは `PASS` か残ったブロック理由を受け取ります(先頭行が `BLOCKED` の報告はすぐに伝えられ、途中の報告は伝えられません)。既定ではオフで、実装がすべて終わったところでレビュアー1人が変更全体をレビューします。レビューなしのコミット、マージ、チェリーピック、devops への委任はブロックされ、`XIEGENT_END_REVIEW=off` でオフにできます。別のモデルファミリーにレビューを頼むには、reviewer タスクの `impl_model` 引数を使います。
- 危険なコマンド(force push、インストール済みのコピーの直接編集など)を止めます。
- 学んだこととあなたが訂正したことをメモリに保存し、似た状況になったら思い出します。
- メモリストアにプライベートのリモートがある場合、セッション開始時にそれを pull し、Pi-Bolt とパッケージのバージョンをほかの PC とそろえ、メモリを保存した後に push します。公開リポジトリや、プライベートと確認できていないリモートには push しません。認証情報は各 PC で `/login` を実行します。
- ツール出力の中の秘密情報をマスクします。
- リードへの質問(`ask_user`)に制限時間がない場合は、10 分を足します。答えがないと、推奨の選択肢で元に戻せる作業だけを進めます。デプロイ、削除、マージのように元に戻しにくい作業は、判断の依頼として残します。
- ターンごとに変更されたファイルをバックアップし、作業が終わると OS 通知を送ります。
- ドキュメントとコードを検索します(context7、grep.app)。クエリ、あなたの IP アドレス、クライアント名とバージョンがこれらの外部サービスに送られます。
- サブエージェントが5分を超えて出力しない場合、リードに1回通知します。
- `codegraph` が `PATH` にあれば、git リポジトリのローカルなグラフインデックスをバックグラウンドで用意します(テレメトリはオフ)。`explore`、`debugger`、`planner`、`reviewer` は呼び出しの流れを追うのにまずこれを使い、足りなければ `grep`/`read` で続けます。
- サブエージェントの `librarian` は Web 検索 `keenable_search`(Keenable)を使います。`KEENABLE_API_KEY`(環境変数または `~/.xiegent/secrets/web-search.env`)があればキー付きで呼び(月 100,000 回の無料検索)、なければキーなしのエンドポイントを使い(IP ごとに1時間 1,000 回)、クエリは Keenable に送られます。
- Reflection の直後に、セッションの会話とあなたが追加した資料(`raw/`)をメモリストアの `wiki/` ページに自動で整理し、Recall と `memory` ツールで再び見つけます(`XIEGENT_WIKI=off` でオフ)。

機能ごとの動作、設定、オフにする方法は [docs/features.md](docs/features.md) にあります。

## 役割ごとのモデル

役割ごとのモデルは、`config/role-model-table.json` がログイン済みのモデルの中から決めます。

- planner·backend·debugger·devops: GPT-6.2 Sol と Gemini 4 Neon が交代で担当し、どちらも使えなければ Claude Sonnet 5.6
- frontend·designer: Claude Sonnet 5.6(フォールバックは Gemini 4 Neon)
- reviewer: Claude Opus 5.6、GPT-6.3 Astra、Gemini 4 Neon が交代で担当し、実装したモデルと別の会社を優先します
- security-reviewer: Claude Fable 5.2(フォールバックは Claude Opus 5.6)
- explore·librarian·qa: DeepSeek V4.1 Flash Fast(難しい作業は GPT-6.1 Terra)

`~/.pi/agent/xiegent-task.json` で別のモデルを指定した役割は、その設定に従います。Orca ワーカー、ボット、表で決まらない役割は、下の既定値(`config/xiegent-task.json`)を使います。スコアは既定値を選んだ理由です。各列は1つの発表元の数値です(2026-11-12 確認)。Vals の列はすべてのモデルを同じハーネスで測っています。AA の列では、モデルごとにエージェントと effort が違います。

| モデル | 役割 | Terminal-Bench 4.0 (Vals) | Coding Agent Index (AA) |
|---|---|---|---|
| Claude Opus 5.6 | Lead·planner·backend·reviewer·debugger(security-reviewer のフォールバック) | — | — |
| Claude Opus 5.5 | (以前のバージョン、スコアは参考) | 65.2 | 61.7 |
| Claude Fable 5.2 | security-reviewer | 65.2 | — |
| Claude Sonnet 5.6 | frontend·designer(planner·backend·reviewer·debugger·explore·librarian·devops·qa のフォールバック) | — | — |
| Claude Sonnet 5.5 | (以前のバージョン、スコアは参考) | 64.1 | 59.3 |
| DeepSeek V4.1 Flash (1017 build) | explore·librarian·devops·qa | 31.8 | 46.3 |

スコアの出典、スコアだけでは決めなかった理由、モデルごとの設定とフォールバックの順番は [docs/models.md](docs/models.md) にあります。

リードとサブセッションには、そのセッションのモデルがよく間違えることを並べた注意メモを渡します(別のモデルにフォールバックしたサブエージェントは、そのモデルのメモを受け取ります)。メモは [config/model-prompts.md](config/model-prompts.md) にあり、各行の根拠(独立した情報源が2つ以上)は [docs/model-prompts-evidence.md](docs/model-prompts-evidence.md) にあり、`XIEGENT_MODEL_NOTES=off` でオフにできます。

## あなたが自分ですること

エージェントに任せられないことだけを挙げます。必要なときはエージェントが教えます。

- 設計の承認: エージェントが聞いてきたときに答えます。
- `/skill-drafts approve <name>`: エージェントが書いたスキルの下書きをインストールします。
- `/xiegent-recommend-models`: ログインを変えた後に、役割とモデルの推薦をもう一度確認し、承認した差分だけを保存します。
- `/rewind`: 最近のターンを一覧表示します。`/rewind <number>` は、そのターン以降にエージェントが `edit`/`write` で変えたファイルを元に戻します(確認後に実行。bash で変えたファイルは含まれません)。

## アップデート

上のインストールの節にある、使っている OS の1行コマンドをもう一度実行し、その後 pi で `/reload` を実行します。

## 構成

<details>
<summary>フォルダーとスキル</summary>

| パス | 内容 |
|---|---|
| `extensions/` | 主要な拡張バンドル6つ(`package.json` の `pi.extensions` は、Orca の補助拡張 3 つと役割モデル推薦も登録します): `xiegent-task`、`xiegent-review`(redact·jev·warden·replycheck·continue)、`xiegent-memory`(memory·retro·skilldraft)、`xiegent-ux`(visual·clarify·notify·handoff)、`xiegent-guard`(longcall·gate·reads·design-gate·guardrails)、`xiegent-checkpoint`。役割のプロンプトは `extensions/xiegent-task/agents/` にあります。`xiegent-guardrails` はライブチェックアウトでの編集をブロックし、`/readonly` を提供し、push の前に検証します。`xiegent-replycheck` は選んだ返信の言語と連続した権限の質問を確かめます。韓国語モードでは、英語中心のツール結果の末尾に韓国語で返信するよう促すリマインダーを、モデルへのリクエストごとに最大1回追加します。この一覧にないサブモジュールもあります: `xiegent-ux` の bg(`bg_run`、`bg_stop`)と git-lifecycle、`xiegent-guard` の noninteractive と write-guard |
| `xiegent-agy` | Antigravity CLI(agy)用プラグインは、別のプライベートリポジトリに分けました |
| `skills/accessibility/` | WCAG 2.2 のアクセシビリティレビューと仕様(addyosmani/web-quality-skills) |
| `skills/caveman-explore/` | 読み取り専用のコード探索: 最初のターンで広く検索し、読んだ行だけを引用します(JuliusBrussee/caveman) |
| `skills/clarify/` | `/clarify`: 元に戻しにくい選択だけを質問してから実行します |
| `skills/delegation-brief/` | サブタスクの指示書の短い形式(足りない項目は知らせるだけで拒否しません) |
| `skills/dev-team/` | チームモードの手順 |
| `skills/diagnosing-bugs/` | 仮説の前に再現ループ(テスト、curl、CLI)を作るバグと性能退行の診断(mattpocock/skills) |
| `skills/device-qa/` | adb で実機やエミュレーターに QA チェックリストを実行します。実機の iPhone と Android 向けの Maestro フローは `flow.md` にあります |
| `skills/domain-modeling/` | ドメイン用語を検証し、用語集と設計上の決定(ADR)に記録します(mattpocock/skills) |
| `skills/doubt-driven-development/` | 重要な決定を確定する前に、新しいコンテキストのレビュアーで反証を試みます(addyosmani/agent-skills) |
| `skills/focus-lens/` | 話がさまよう依頼では、上位の目標を置き、重要な変数を1つに絞ってから実行します |
| `skills/guard-runtime-input-review/` | シェルガードが見る生のテキストと実行時の引数の違いから生じる迂回をレビューします(自作) |
| `skills/pr/` | 図、変更前後の根拠、元に戻せるかどうかを含む PR 本文のテンプレート(mattpocock/skills) |
| `skills/prototype/` | 1つの設計上の問いに答える使い捨てのプロトタイプ(ロジックまたは UI)(mattpocock/skills) |
| `skills/retro/` | ユーザーの訂正の後、直す前に、振り返りをメモリに書きます(`XIEGENT_RETRO=on` のときは強制します) |
| `skills/source-driven-development/` | 公式ドキュメントを優先する情報源の順、引用のルール、取得した内容をデータとして扱うこと(addyosmani/agent-skills) |
| `skills/tdd/` | 合意した公開境界でだけテストし、テスト1つ・実装1つを繰り返す TDD(mattpocock/skills) |
| `skills/visualize/` | 数値の比較、推移、構造図を単独の HTML ページとして示します |
| `skills/wayfinder/` | 1セッションでは大きすぎる計画を、地図とローカルな判断チケットに変えます(mattpocock/skills) |
| `skills/writing-for-agents/` | エージェントが読むスキルと指示文書を書く原則(mattpocock/skills) |
| `skills/xiegent-setup/` | 新規インストール向けの診断、インストール、初回利用のガイド(`/xiegent-setup` コマンドがプライベートリポジトリ、モデル推薦、追加スキルの質問を扱います)。check.mjs による確認付き |
| `config/` | モデルの対応、常時オンの出力ルール(i-have-adhd)、models.json の例 |
| `docs/` | プロンプトの基準、評価、設計の記録 |

33 個のスキルを同梱しています。`package.json` の `pi.skills` に既定で登録する 24 個のスキルのうち、5 個(`code-review`、`pr`、`worklog`、`writing-for-agents`、`xiegent-setup`)だけがモデルのスキル説明一覧に載り、残りの 19 個は `/<名前>` で直接呼び出すか、役割が必要なときに読みます。残りの 9 個のスキルは `/xiegent-setup` で任意に登録します。既定の一覧にないスキルも、役割の指示がそのファイルを直接指していれば読めます。

子エージェントはスキル一覧なしで始まります。代わりに、役割のプロンプトが対応するスキルを絶対パスで示します(debugger→diagnosing-bugs、backend·frontend→tdd、devops→pr、planner·reviewer→writing-for-agents、qa→device-qa、explore→caveman-explore、librarian→source-driven-development、designer→accessibility、security-reviewer→guard-runtime-input-review)。それ以外のスキルは、リードがパスで指示書に入れます。

アーカイブしたスキル: review-page、check-my-project、visual-my-project、setup-project はほとんど使われず、2026-11-17 に削除しました。flow-device-qa は `skills/device-qa/flow.md` に統合しました。どれかを戻すには `git checkout 9ff58c0 -- skills/<name>` を使い、そのスキル自身のテストを同じコミットから取得します。

外部スキルは信頼できる出典(例: `anthropics/skills`)からだけ取り込み、リモート参照ではなく特定のコミットに固定して、`skills/<name>/` にコピーします。元のリポジトリの URL、固定したコミットの SHA、ライセンスをスキルフォルダー内に(必要なら `NOTICE.md` にも)記録し、`scripts/` フォルダーがある場合は、取り込む前にスクリプトの全文を自分で読みます。取り込んだスキルは `tests/skills-spec.test.mjs` の仕様チェックにも通っている必要があります。

</details>

サードパーティの出典は `NOTICE.md` に並んでいます。

## ライセンス

このリポジトリは [Apache License 2.0](LICENSE)(SPDX: `Apache-2.0`)で公開しています。著作権表示は、[LICENSE](LICENSE) の `Copyright (c) 2026 inhyoe (https://github.com/inhyoe)` です。やさしい言い方では次のとおりです。

- **できること**: 個人、組織、企業による商用利用を含む、利用、変更、再配布。
- **必要なこと**: コピーには [LICENSE](LICENSE) を添えます。ファイルを変更した場合はその旨を記し、既存の著作権、特許、商標、帰属の表示([NOTICE.md](NOTICE.md) を含む)を維持します。
- **商標**: 作品の出所を説明する範囲を超えて、推奨や宣伝のために著作権者([inhyoe](https://github.com/inhyoe))の名前やマークを使わないでください。
- この説明は要約にすぎません。正確な条件は [LICENSE](LICENSE) の本文が決めます。

### サードパーティの資料

他のプロジェクトから取り込んだ資料は元のライセンスを保ち、このリポジトリの Apache-2.0 には変更していません。ファイルごとの一覧は [NOTICE.md](NOTICE.md) にあります。MIT の全文は NOTICE.md(ponytail、mattpocock/skills)と一部のスキルフォルダーの `LICENSE.md` にあり、それ以外はそれぞれの元のリポジトリのライセンスに従います。

- **SUL-1.0**: [code-yeongyu/oh-my-openagent](https://github.com/code-yeongyu/oh-my-openagent) から取り込んだエージェントのプロンプト(`explore`、`librarian`)、そして `xiegent-task` と `visualize` の設計。SUL-1.0 は、再配布を無料の非商用利用に限ります。
- **Apache-2.0**: [anthropics/skills](https://github.com/anthropics/skills)、[google/elephant-goldfish-model](https://github.com/google/elephant-goldfish-model)、[JuliusBrussee/caveman](https://github.com/JuliusBrussee/caveman)
- **MIT**: pi `examples/extensions/subagent`、[NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent)(worktree 分離)、pi-warden(Ryan Gapac)、[ayghri/i-have-adhd](https://github.com/ayghri/i-have-adhd)、[obra/superpowers](https://github.com/obra/superpowers)、[github/spec-kit](https://github.com/github/spec-kit)、[Fission-AI/OpenSpec](https://github.com/Fission-AI/OpenSpec)、[DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail)、[addyosmani/agent-skills](https://github.com/addyosmani/agent-skills)、[addyosmani/web-quality-skills](https://github.com/addyosmani/web-quality-skills)、[mattpocock/skills](https://github.com/mattpocock/skills)
