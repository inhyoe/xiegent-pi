[English](README.md) | [한국어](README.ko.md) | [日本語](README.ja.md) | [简体中文](README.zh-cn.md)

<h1 align="center"><img src="docs/images/hero.png" alt="Xiegent" width="900"></h1>

<p align="center">pi에 붙이는 확장 묶음입니다. 요청만 하면 에이전트가 계획, 위임, 리뷰, 커밋까지 알아서 진행합니다. 외워야 할 명령은 없습니다.</p>

<p align="center">
<a href="https://github.com/inhyoe/xiegent-pi/actions/workflows/test.yml"><img src="https://github.com/inhyoe/xiegent-pi/actions/workflows/test.yml/badge.svg" alt="테스트"></a>
<a href="https://github.com/inhyoe/xiegent-pi/actions/workflows/codeql.yml"><img src="https://github.com/inhyoe/xiegent-pi/actions/workflows/codeql.yml/badge.svg" alt="CodeQL"></a>
<a href="NOTICE.md"><img src="https://img.shields.io/badge/license-Apache--2.0_%2B_SUL--1.0_parts-blue" alt="라이선스: Apache-2.0 + SUL-1.0 일부"></a>
<a href="package.json"><img src="https://img.shields.io/badge/node-%3E%3D22.19-brightgreen" alt="Node.js 22.19 이상"></a>
</p>

<p align="center"><a href="#설치-새-컴퓨터">설치</a> · <a href="#벤치마크">벤치마크</a> · <a href="docs/features.md">문서</a></p>

## 벤치마크

### Terminal-Bench 4.0 shadow-relay

<!-- headline:start -->
| shadow-relay | pi + xiegent | Claude Code + ECC |
|---|---|---|
| 결과 | 통과 | 통과 |
| 출력 토큰(리드 + 하위 에이전트) | **81,463** <sub>4.7배 적음</sub> | 381,635 |
| 리드 세션 입력 토큰(캐시 포함) | **1,490,609** <sub>2.7배 적음</sub> | 4,061,450 |
| 에이전트 시간 | 1,644초 | 1,475초 |
| 응답한 모델 | Claude Opus 5.5·Claude Sonnet 5.5·Muse·GPT-6.1 Sol | Claude Opus 5.5·Claude Sonnet 5.5 |
<!-- headline:end -->

<sub>Terminal-Bench 4.0 shadow-relay, 같은 과제·같은 리드 모델(Claude Opus 5.5)·같은 과제 지시문 원문. [측정 방법](#how-this-was-measured)</sub>

<p align="center"><img src="docs/images/bench-shadow-relay.png" alt="Terminal-Bench 4.0 shadow-relay의 출력 토큰과 리드 세션 입력 토큰: pi + xiegent 81,463·1,490,609, Claude Code + ECC 381,635·4,061,450. 에이전트 시간 1,644초와 1,475초, 둘 다 통과" width="900"></p>

<a id="how-this-was-measured"></a>
<details>
<summary>측정 방법</summary>

**위 shadow-relay 실행.** Terminal-Bench 4.0 `shadow-relay`를 두 칸 모두 통과했습니다. 아래 공식 비교의 shadow-relay 줄과 같은 실행입니다.

두 실행에서 같았던 것(7개):
- 과제: Terminal-Bench 4.0 `shadow-relay`
- 리드 모델: Claude Opus 5.5
- 생각 수준: `reasoning_effort` xhigh
- 하네스: harbor `feea734`
- 제한 시간: 7,200초
- 과제 지시문 원문과 컨테이너 자원
- 실행일: 2026-11-13

달랐던 것(2개):
- 지시문 앞 문장: 앞 문장의 구조는 같았지만 역할 이름은 달랐습니다. 각 칸이 과제 지시문 앞에 붙인 한 문장으로, 계획·테스트 우선 구현·리뷰 역할을 쓰라는 내용입니다. 두 앞 문장 원문은 데이터 파일의 `prefixes`에 있습니다.
- 모델: 각 도구가 자기 설정으로 모델을 골랐습니다. 응답한 모델: xiegent는 Claude Opus 5.5·Claude Sonnet 5.5·Muse·GPT-6.1 Sol, ECC는 Claude Opus 5.5·Claude Sonnet 5.5입니다.

버전: xiegent `b1776e1`, pi 1.5.2, Claude Code 2.1.323.

토큰 집계: 출력 토큰은 리드와 하위 에이전트 세션을 더한 값입니다(xiegent 27,177 + 54,286, ECC 130,106 + 251,529). 입력 토큰은 두 실행 모두 harbor `AgentContext`의 리드 세션 값이며 캐시를 포함합니다.

헤드라인에 비용이 없는 이유: 이 실행의 xiegent `cost_usd`는 harbor가 리드 pi 세션만 읽은 값이라 하위 에이전트 호출 비용이 빠져 있고, ECC 값은 총액이어서 기준이 다릅니다.

원자료: [`docs/benchmarks/terminal-bench-2026-11-13.json`](docs/benchmarks/terminal-bench-2026-11-13.json)에 있는 `pi-xiegent`·`claude-ecc` shadow-relay 항목.

**공식 비교: 과제 6개.** 같은 리드 모델(Claude Opus 5.5), Terminal-Bench 4.0 과제 6개, 과제당 1회: pi + xiegent는 3개, Claude Code + ECC는 2개를 통과했습니다.

<p align="center"><img src="docs/images/bench-six-tasks.png" alt="Terminal-Bench 4.0 과제 6개의 통과·실패와 그룹별 제한 시간. pi + xiegent 3/6, Claude Code + ECC 2/6" width="900"></p>

<!-- bench:start -->
| 과제 | pi + xiegent | Claude Code + ECC |
|---|---|---|
| heat-pump-warranty | 실패 · 18분 | 실패 · 24분 |
| biped-contact-dynamics | **통과 · 60분** | 실패(시간 초과) · 60분 |
| freecad-impeller | 실패 · 10분 | 실패 · 30분 |
| shadow-relay | 통과 · 27분 | 통과 · 25분 |
| intrastat-meldung | 통과 · 30분 | 통과 · 37분 |
| atrx-vep-crispr | 실패 · 17분 | 실패 · 19분 |
| **통과 수** | **3/6** | **2/6** |
<!-- bench:end -->

한계와 읽는 법:
- 과제 6개·각 1회라 통계적 결론이 아닙니다.
- 앞의 3개(시범)는 제한 시간 3,600초, 뒤의 3개는 7,200초입니다. 설치·로그인 문제로 무효(invalid)·보류(held)가 된 기록은 집계에서 뺐습니다.
- 여섯 과제에서 응답한 모델: xiegent는 Claude Opus 5.5·DeepSeek V4.1 Flash Fast·Claude Sonnet 5.5·Muse·GPT-6.1 Sol, ECC는 Claude Opus 5.5·Claude Sonnet 5.5입니다.
- 이 표에서는 비용을 비교하지 않습니다. xiegent 칸의 `cost_usd`는 harbor가 리드 pi 세션만 읽은 값이고 ECC 칸은 Claude Code 총액이라 기준이 다릅니다.
- 두 칸 모두 리드 모델은 Claude Opus 5.5, xiegent 커밋은 `b1776e1`, 실행일은 2026-11-13입니다. 원자료는 [`docs/benchmarks/terminal-bench-2026-11-13.json`](docs/benchmarks/terminal-bench-2026-11-13.json)에 있습니다.

</details>

## 왜 xiegent

- **원하면 계획부터 씁니다.** 계획을 요청하면 편집보다 계획이 먼저 나오고, 큰 설계는 `planner` 역할이 맡습니다.
- **역할별로 맡깁니다.** 설계·구현·리뷰·조사를 하위 에이전트에게 나눠 맡기고, 각자 역할에 배정된 모델로 돌리며, 모델이 실패하면 다른 모델로 다시 시도합니다.
- **커밋 전에 리뷰합니다.** 리뷰 없이는 commit·merge·cherry-pick이 막히고, 리뷰는 다른 모델 계열에서 받을 수 있습니다(`impl_model`).
- **위험한 명령을 막습니다.** force push와 설치본 직접 편집은 막습니다.
- **지적받은 것을 기억합니다.** 배운 것과 지적받은 것을 기억에 저장하고, 비슷한 상황이 오면 떠올려 씁니다.
- **`/clarify`로 먼저 묻고, 시크릿은 가립니다.** `/clarify <요청>`은 저장소를 먼저 읽고, 되돌리기 어렵거나 결과를 바꾸는 선택만 묻습니다. 도구 출력 속 시크릿은 가립니다.

## 준비물

- 공식 pi(기본). Pi-Bolt는 설치할 때 `PI=pi-bolt`를 붙일 때만 씁니다.
- Node.js 22.19.0 이상, git
- Windows: Git for Windows(Git Bash 포함). 설정 파일을 심볼릭 링크로 걸기 때문에 개발자 모드(설정 > 시스템 > 개발자용)를 켜거나 PowerShell을 관리자 권한으로 엽니다.
- 모델 구독 하나 이상. 아래 표의 공급자를 다 갖추지 않아도 됩니다('구독이 적을 때' 참고).

## 설치 (새 컴퓨터)

처음 설치할 때 터미널에서 **English / 한국어** 중 하나를 고릅니다. 이미 설치했거나 대화형 터미널이 없으면 저장된 언어를 쓰고, 저장값이 없으면 한국어로 시작합니다. 업데이트 때는 다시 묻지 않습니다.

- 설치 언어를 미리 정하려면 macOS·Linux에서 아래 명령의 `| bash`를 `| XIEGENT_LANGUAGE=ko bash`로 바꿉니다. Windows에서는 해당 PowerShell 창에서 먼저 `$env:XIEGENT_LANGUAGE = 'ko'`를 실행합니다. 영어는 `en`입니다. 이 변수를 설정한 채 다시 설치하면 저장한 언어보다 우선합니다.
- 설치 뒤에는 pi에서 `/xiegent-language en` 또는 `/xiegent-language ko`를 실행하고 **새 세션**을 엽니다. 진행 중인 세션의 언어는 바뀌지 않습니다. 특정 답변이나 문서만 다른 언어로 요청해도 기본값은 바뀌지 않습니다.
- 개인 설정은 `PI_CODING_AGENT_DIR`(기본 `~/.pi/agent`) 아래 `xiegent-ui.json`에 저장합니다. 형식이 깨졌거나 링크인 파일은 덮어쓰지 않습니다. 원본을 보관하고 경로와 파일 형식을 확인한 뒤 다시 시도하세요. 이전 언어로 돌아가려면 같은 명령으로 이전 값을 지정합니다.
- 사용자 화면과 답변의 언어만 선택합니다. 에이전트 사이의 지침은 영어로 유지하고, 명령·경로·도구 출력·인용 원문은 번역하지 않습니다. 기존 개인 지침과 언어가 충돌하면 해당 지침을 직접 확인하세요.

### 1. macOS·Linux

```bash
curl -fsSL https://raw.githubusercontent.com/inhyoe/xiegent-pi/main/scripts/get.sh | bash
```

### 2. Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/inhyoe/xiegent-pi/main/scripts/get.ps1 | iex
```

### 3. AI에게 맡기기

쓰고 있는 AI 에이전트에게 아래 한 문장을 붙여 넣습니다.

```text
Install xiegent-pi by following https://raw.githubusercontent.com/inhyoe/xiegent-pi/main/docs/install-for-agents.md
```

### 4. 업데이트

같은 줄을 다시 실행합니다. 설치 폴더에 커밋하지 않은 변경이 있거나 fast-forward가 되지 않으면 아무것도 지우지 않고 이유를 알려 준 뒤 멈춥니다.

위 명령은 `~/xiegent-pi`에 저장소를 받고 `install.sh`를 실행합니다. `pi`가 없으면 Pi-Bolt가 있어도 설치하지 않고 공식 pi 설치를 안내한 뒤 멈춥니다. 환경변수로 바꿀 수 있습니다(모두 선택).
- `XIEGENT_DIR`: 설치 폴더(기본 `~/xiegent-pi`)
- `XIEGENT_REF`: 받을 브랜치나 태그(기본 `main`)
- `PI`: 쓸 실행 파일(기본 `pi`. Pi-Bolt를 쓰려면 `PI=pi-bolt`)
- `XIEGENT_PRIVATE_REPO`: 개인 저장소(비공개, `계정/저장소` 또는 URL). `~/.xiegent/memory`가 없을 때만 거기에 받습니다. 기억과 개인 설정(문체, 모델 배치, 개인 패키지, 외부 스킬, MCP)이 함께 옵니다. 설치 뒤 `/xiegent-setup`이 같은 일을 묻고 하므로 이 변수는 호환용 수동 경로입니다.

macOS·Linux는 `curl -fsSL <주소> | XIEGENT_PRIVATE_REPO=<계정>/<저장소> bash`처럼 `bash` 앞에, Windows는 `$env:XIEGENT_PRIVATE_REPO = '<계정>/<저장소>'`를 먼저 실행해 넘깁니다.

### 설치 뒤

1. 아래 표를 보고 가진 구독에 로그인합니다. ChatGPT 구독(Codex)은 pi에서 `/login openai-codex`입니다.
2. pi를 다시 시작하거나 `/reload`를 실행한 뒤 `/xiegent-setup`을 실행합니다(`/skill:xiegent-setup`을 입력해도 같은 흐름입니다). 다음 순서로 묻습니다.
   1. 진단: 설치 상태를 확인합니다.
   2. 개인 저장소: `~/.xiegent/memory`가 없을 때만 `비공개 저장소가 있나요?`라고 묻고, 있다고 하면 GitHub `계정/저장소`만 받아 gh 로그인으로 받아 옵니다. 토큰은 묻지 않습니다.
   3. 모델 추천: 로그인한 구독으로 역할별 모델 추천 표를 보여 주고, 승인하면 차이만 `~/.pi/agent/role-model-table.json`에 저장합니다.
   4. 부가 스킬: `부가 스킬을 설치할까요?` 체크리스트(스킬 9개와 텔레그램 묶음)에서 고른 것만 설치합니다. `impeccable`은 외부 엔진 다운로드와 사용 핑이 있어 고르기 전에 안내합니다.

| 공급자 | 쓰는 곳 | 준비 |
|---|---|---|
| `anthropic` | planner·backend·reviewer·debugger·security-reviewer·frontend·designer, 그리고 frontend·designer를 뺀 아홉 역할의 대체(Sonnet 5.6·Opus 5.6) | pi에서 `/login` |
| `commandcode` | explore·librarian·devops·qa(DeepSeek V4.1 Flash Fast), 기억 반성·정리, Jev 분류(작업 난이도·가벼운 요청 판정) | pi에서 `/login`. 없으면 역할은 `fallback`(Sonnet 5.6)으로, Jev는 OpenCode Zen 무료 모델, Vercel AI Gateway 순서로 넘어갑니다 |

표의 역할은 `config/xiegent-task.json`의 기본값입니다. 로그인한 구독에 따라 각 역할이 실제로 쓰는 모델은 '역할별 모델' 절에 있습니다.

구독이 적을 때는 두 가지 길이 있습니다.
- 그대로 둡니다. 로그인하지 않은 공급자의 모델이 실패하면 그 역할의 `fallback` 목록 순서로 다음 모델이 맡습니다.
- 로그인한 구독으로 역할을 맞춥니다. `/xiegent-setup`의 모델 추천 단계(로그인을 바꾼 뒤에는 `/xiegent-recommend-models`)가 로그인한 모델을 고릅니다. 손으로 정할 때는 차이만 `~/.pi/agent/role-model-table.json`(필요하면 `~/.pi/agent/xiegent-task.json`)에 둡니다. 설치가 `xiegent-task.json`을 배포 파일의 링크로 걸기 때문에, 링크를 따라 `config/xiegent-task.json`을 고치면 업데이트가 멈춥니다. 링크는 지우고 바꿀 키만 담은 새 파일로 바꾼 뒤 고칩니다([자세히](skills/xiegent-setup/SKILL.md)). 빈 `model`은 지금 세션의 모델과 thinking을 그대로 물려받습니다.

CI는 Linux·macOS·Windows에서 격리된 설치 스모크 검사를 실행합니다.

`install.sh`는 다음 일을 합니다.
- `config/xiegent-task.json`(역할별 모델 매핑), `config/xiegent-memory.json`, `config/xiegent-clarify.json`, `config/APPEND_SYSTEM.md`를 `~/.pi/agent`에 링크합니다.
- `models.json`이 없을 때만 예시 파일을 복사합니다.
- `config/packages.json`에 적힌 pi 패키지(`npm:pi-ask-user` 등)를 설치합니다.
- 이 저장소를 pi 패키지로 등록합니다.
- `~/.xiegent/memory/overlay`가 있으면 개인 설정을 공개 설정 위에 덮습니다.

### Google AI Ultra (Gemini 4)

Google AI Ultra 개인 구독으로 Gemini 4(Hydrogen·Neon·Carbon)를 쓰려면 공식 pi 1.9.0 이상에서 `/login google-ai-ultra`를 씁니다. Google이 허용한 앱 목록에 Pi는 있고 Pi-Bolt는 없습니다([목록](https://aistudio.google.com/docs/google-ai-plan-in-other-apps), 2027-01-09까지 시범). Pi-Bolt는 Google이 허용한 Pi-Bolt 전용 OAuth 클라이언트가 생기기 전까지 이 로그인을 못 씁니다([이슈 #381](https://github.com/opensec-git/Pi-Bolt/issues/381), 2026-12-16 기준 열림). 이전에 이 로그인을 옮기려던 [PR #380](https://github.com/opensec-git/Pi-Bolt/pull/380)은 2026-12-10에 병합되지 않고 닫혔습니다. 그때까지는 공식 pi를 권장합니다. pi의 로그인 정보를 Pi-Bolt에서 쓰면 Google 정책상 이 기능의 접근이 영구히 막힐 수 있습니다.

## 첫 요청

pi에서 평소처럼 말하면 됩니다. 예: `이 저장소 구조를 한 문단으로 요약해 줘`

- 먼저 정하고 싶은 것이 있으면 요청 앞에 `/clarify`를 붙입니다. 되돌리기 어렵거나 결과를 바꾸는 선택만 묻습니다.
- 편집 전에 계획을 보고 싶으면 계획부터 요청합니다.
- 하위 에이전트가 돌면 입력창 아래에 한 줄씩 진행 상황이 보입니다. 입력창이 비었을 때 `↓`를 누르면 에이전트 목록이 열립니다.
- 작업이 끝나면 OS 알림이 옵니다.

## 자주 찾는 끄기

| 끄고 싶은 것 | 환경변수 |
|---|---|
| 작업 완료·질문 OS 알림 | `XIEGENT_NOTIFY=off` |
| 지적 뒤 회고 저장 강제 켜기 (기본 꺼짐) | `XIEGENT_RETRO=on` 또는 `~/.pi/agent/xiegent-retro.json`의 `"enabled": true` (비어 있지 않은 `XIEGENT_RETRO` 우선) |
| 작업별 자동 리뷰 켜기(기본 꺼짐) | `XIEGENT_AUTO_REVIEW=on` |
| 리뷰 없이 commit·merge·cherry-pick·devops 위임 막는 끝 리뷰 게이트 끄기 | `XIEGENT_END_REVIEW=off` |
| 응답 언어·허락 질문 교정 | `XIEGENT_REPLYCHECK=off` |
| Orca 창 리드(모드 B)만 받는 3계층 규칙(Orca `claude`·`antigravity` 워커 배치, `config/three-tier.md`). T2 `claude` 워커가 따르는 역할 파일(`~/.claude/agents/<역할>.md`)은 Xiegent-Agy 플러그인이 만들고 Xiegent-Pi는 읽기만 합니다. Xiegent-Pi만 설치했으면 이 파일이 없어 모든 역할이 T1(`task`)으로 돕니다 | `XIEGENT_THREE_TIER=off` |
| agy(`antigravity`) 워커 지시서 길이 검사(800 UTF-16 단위를 넘는 `--spec-file`은 짧은 지시서+전문 파일로 바꾸고, 긴 인라인 `--spec`은 막음) | `XIEGENT_AGY_SPEC=off` |
| 세션 대화·자료 자동 위키(ai-docs) 반영 | `XIEGENT_WIKI=off` |

환경변수는 pi를 시작하기 전에 정합니다. macOS·Linux는 셸 설정 파일에 `export XIEGENT_NOTIFY=off`를 넣고, Windows는 `setx XIEGENT_NOTIFY off`를 실행한 뒤 pi를 다시 시작합니다. 나머지 기능의 끄는 법은 [docs/features.md](docs/features.md)에 있습니다.

## 자동으로 하는 일

- 일을 나눠 하위 에이전트(설계, 구현, 리뷰, 조사)에게 맡기고, 실패하면 다른 모델로 다시 시도합니다.
- 구현 작업에 검사 명령(`checks`)을 붙이면, 자식이 끝날 때 하네스가 허용 목록 안의 명령을 직접 실행해 완료 알림에 `checks: PASS/FAIL`을 넣습니다.
- `XIEGENT_AUTO_REVIEW=on`일 때만(기본 꺼짐) `backend`/`frontend`(결정적 `checks` 통과 후)와 `planner`(설계 문서) 작업은 다른 회사 리뷰어 둘(A·B)이 편집 없이 동시에 검토하고(기본 표의 리뷰어는 Opus·Astra·Neon이고, 구현한 모델은 빠지며, B는 구현한 모델과도 다른 회사여야 합니다. B가 없으면 A 단독이고, 한 명도 없으면 리뷰하지 못했다고 리드에게 알립니다), `[Nit]`은 완료 알림에만 남기며 합친 `[막음]`만 A가 수정한 뒤 `checks`와 B의 해당 지적·변경 줄 재확인을 최대 두 번 거쳐 `PASS` 또는 남은 차단 사유를 리드에게 전합니다(첫 줄 `BLOCKED`는 즉시 전달, 중간 보고는 알리지 않음)(기본은 꺼져 있고, 구현이 모두 끝나면 reviewer 1회가 전체 변경을 리뷰합니다. 리뷰 없이 commit·merge·cherry-pick·devops 위임은 막히며 `XIEGENT_END_REVIEW=off`로 끕니다. 다른 계열 리뷰는 reviewer task의 `impl_model` 인자).
- 위험한 명령(force push, 설치본 직접 편집 등)을 막습니다.
- 배운 것과 지적받은 것을 기억에 저장하고, 비슷한 상황이 오면 떠올려 씁니다.
- 기억 저장소에 비공개 원격이 있으면 세션 시작 때 받아 오고 Pi-Bolt·패키지 버전을 다른 PC와 맞추며, 기억을 저장한 뒤 올립니다. 공개 저장소나 비공개로 확인되지 않은 원격으로는 올리지 않고, 로그인 정보는 PC마다 `/login`합니다.
- 도구 출력 속 시크릿을 가립니다.
- 리드의 질문(`ask_user`)에 시간 제한이 없으면 10분을 넣습니다. 답이 없으면 되돌릴 수 있는 일만 추천안으로 진행하고, 배포·삭제·병합처럼 되돌리기 어려운 일은 결정 요청으로 남깁니다.
- 턴마다 바뀌는 파일을 백업하고, 작업이 끝나면 OS 알림을 보냅니다.
- 문서와 코드 검색(context7, grep.app)을 씁니다. 검색어와 함께 IP 주소, 클라이언트 이름과 버전이 외부 서비스로 나갑니다.
- 5분 넘게 출력이 없는 하위 에이전트가 있으면 리드에게 한 번 알립니다.
- `codegraph`가 `PATH`에 설치되어 있으면 git 저장소의 로컬 그래프 인덱스를 백그라운드에서 준비하고(텔레메트리 끔), `explore`·`debugger`·`planner`·`reviewer`가 호출 흐름 탐색에 먼저 쓴 뒤 부족하면 `grep`/`read`로 이어갑니다.
- 하위 `librarian`은 웹 검색 `keenable_search`(Keenable)를 씁니다. `KEENABLE_API_KEY`(환경변수 또는 `~/.xiegent/secrets/web-search.env`)가 있으면 키로(월 10만 건 무료), 없으면 키 없는 엔드포인트로(IP당 시간당 1,000건) 부르고, 검색어가 Keenable로 나갑니다.
- Reflection 직후 세션 대화와 사용자가 넣은 자료(`raw/`)를 기억 저장소 `wiki/` 페이지로 자동 정리하고, Recall과 `memory` 도구로 찾아 씁니다(`XIEGENT_WIKI=off`로 끔).

기능별 동작, 설정, 끄는 법은 [docs/features.md](docs/features.md)에 있습니다.

## 역할별 모델

역할별 모델은 `config/role-model-table.json`이 로그인한 모델 중에서 정합니다.

- planner·backend·debugger·devops: GPT-6.2 Sol과 Gemini 4 Neon이 번갈아 맡고, 둘 다 쓸 수 없으면 Claude Sonnet 5.6
- frontend·designer: Claude Sonnet 5.6 (대체 Gemini 4 Neon)
- reviewer: Claude Opus 5.6·GPT-6.3 Astra·Gemini 4 Neon이 번갈아 맡고, 구현한 모델과 다른 회사가 먼저입니다
- security-reviewer: Claude Fable 5.2 (대체 Claude Opus 5.6)
- explore·librarian·qa: DeepSeek V4.1 Flash Fast (어려운 작업은 GPT-6.1 Terra)

`~/.pi/agent/xiegent-task.json`에서 다른 모델을 정한 역할은 그 설정을 따릅니다. Orca 워커와 봇, 표가 정하지 못하는 역할은 아래 기본값(`config/xiegent-task.json`)을 씁니다. 점수는 기본값을 고른 근거이며, 열마다 한 기관이 발표한 값입니다(2026-11-12 확인). Vals 열은 모든 모델을 같은 하네스로 재고, AA 열은 모델마다 에이전트와 effort가 다릅니다.

| 모델 | 맡는 역할 | Terminal-Bench 4.0 (Vals) | Coding Agent Index (AA) |
|---|---|---|---|
| Claude Opus 5.6 | 리드·planner·backend·reviewer·debugger (security-reviewer 대체) | — | — |
| Claude Opus 5.5 | (이전 버전, 점수 참고) | 65.2 | 61.7 |
| Claude Fable 5.2 | security-reviewer | 65.2 | — |
| Claude Sonnet 5.6 | frontend·designer (planner·backend·reviewer·debugger·explore·librarian·devops·qa 대체) | — | — |
| Claude Sonnet 5.5 | (이전 버전, 점수 참고) | 64.1 | 59.3 |
| DeepSeek V4.1 Flash (1017판) | explore·librarian·devops·qa | 31.8 | 46.3 |

점수의 출처, 점수만으로 정하지 않은 이유, 모델별 준비와 대체 순서는 [docs/models.md](docs/models.md)에 있습니다.

리드와 하위 세션에는 그 세션 모델이 자주 틀리는 부분을 적은 주의 문구가 들어갑니다(하위는 대체 모델로 넘어가면 그 모델의 문구). 문구는 [config/model-prompts.md](config/model-prompts.md), 줄마다의 근거(독립 출처 2개 이상)는 [docs/model-prompts-evidence.md](docs/model-prompts-evidence.md)에 있고, `XIEGENT_MODEL_NOTES=off`로 끕니다.

## 사용자가 직접 할 일

에이전트가 대신할 수 없는 일만 적었습니다. 필요할 때 에이전트가 알려 줍니다.

- 디자인 승인: 에이전트가 물으면 답합니다.
- `/skill-drafts approve <이름>`: 에이전트가 만든 스킬 초안을 설치합니다.
- `/xiegent-recommend-models`: 로그인을 바꾼 뒤 역할별 모델 추천 표를 다시 보고, 승인한 차이만 저장합니다.
- `/rewind`: 최근 턴 목록을 봅니다. `/rewind <번호>`로 그 턴 이후 에이전트가 `edit`/`write`로 바꾼 파일을 되돌립니다(확인 후 실행, bash로 바뀐 파일은 제외).

## 업데이트

위 설치 절에서 사용한 OS별 한 줄 명령을 다시 실행한 뒤, pi에서 `/reload`를 실행합니다.

## 구조

| 경로 | 내용 |
|---|---|
| `extensions/` | 주요 확장 6묶음(`package.json`의 `pi.extensions`에 Orca 보조 3개와 역할 모델 추천도 등록): `xiegent-task`, `xiegent-review`(redact·jev·warden·replycheck·continue), `xiegent-memory`(기억·retro·skilldraft), `xiegent-ux`(visual·clarify·notify·handoff), `xiegent-guard`(longcall·gate·reads·design-gate·guardrails), `xiegent-checkpoint`. 역할 프롬프트는 `extensions/xiegent-task/agents/`에 있습니다. `xiegent-guardrails`는 live 체크아웃 편집 차단·`/readonly`·push 전 검증을, `xiegent-replycheck`는 선택한 응답 언어와 연쇄 허락 질문을 점검합니다. 한국어 모드에서는 영어가 대부분인 도구 결과 끝에 한국어 응답 알림을 모델 요청마다 최대 한 번 붙입니다. 앞 목록에 없는 하위 모듈도 있습니다: `xiegent-ux`의 bg(`bg_run`·`bg_stop`)·git-lifecycle, `xiegent-guard`의 noninteractive·write-guard |
| `xiegent-agy` | Antigravity CLI(agy)용 플러그인은 별도 비공개 저장소로 분리되었습니다 |
| `skills/accessibility/` | WCAG 2.2 기준 접근성 점검·명세 (addyosmani/web-quality-skills) |
| `skills/caveman-explore/` | 읽기 전용 코드 위치 찾기: 첫 턴에 검색을 넓게 내고 읽은 줄만 인용 (JuliusBrussee/caveman) |
| `skills/clarify/` | `/clarify`: 되돌리기 어려운 선택만 묻고 실행 |
| `skills/delegation-brief/` | 하위 작업 지시문의 짧은 양식(빠진 칸은 알려만 주고 거절하지 않음) |
| `skills/dev-team/` | 팀 모드 절차 |
| `skills/diagnosing-bugs/` | 가설보다 재현 루프(시험·curl·CLI)를 먼저 만드는 버그·성능 회귀 진단 절차 (mattpocock/skills) |
| `skills/device-qa/` | adb로 실기기·에뮬레이터 QA 체크리스트 실행, 실기기 iPhone·Android의 Maestro 흐름은 `flow.md` |
| `skills/domain-modeling/` | 도메인 용어를 검증하고 용어집·설계 결정(ADR)에 기록 (mattpocock/skills) |
| `skills/doubt-driven-development/` | 확정 전 중요한 결정을 새 맥락의 reviewer로 반증 검토 (addyosmani/agent-skills) |
| `skills/focus-lens/` | 방황 패턴 요청의 상위목표를 정하고 핵심 변수 하나로 좁혀 실행 |
| `skills/guard-runtime-input-review/` | 셸 가드의 원문과 실행 시 인자 차이로 생기는 우회 검토 (자체) |
| `skills/pr/` | 그림·전후 증거·되돌릴 수 있는지를 담는 PR 본문 템플릿 (mattpocock/skills) |
| `skills/prototype/` | 설계 질문 하나에 답하는 일회용 프로토타입(로직·UI) (mattpocock/skills) |
| `skills/retro/` | 사용자 지적 뒤 고치기 전에 회고를 써서 기억에 저장(`XIEGENT_RETRO=on`이면 강제) |
| `skills/source-driven-development/` | 공식 문서 우선 출처 순서·인용 규칙·가져온 내용을 데이터로 다루기 (addyosmani/agent-skills) |
| `skills/tdd/` | 합의한 공개 경계에서만 시험하고 시험 하나→구현 하나를 반복하는 TDD (mattpocock/skills) |
| `skills/visualize/` | 수치 비교·추이·구조도를 독립 HTML 페이지로 표시 |
| `skills/wayfinder/` | 한 세션에 담기 어려운 계획을 지도와 로컬 결정 티켓으로 정리 (mattpocock/skills) |
| `skills/writing-for-agents/` | 에이전트가 읽는 스킬·지침 문서 작성 원칙 (mattpocock/skills) |
| `skills/xiegent-setup/` | 신규 설치 진단·설치·첫 사용 안내(개인 저장소·모델 추천·부가 스킬 질문은 `/xiegent-setup` 명령이 맡음), check.mjs 검사 포함 |
| `config/` | 모델 매핑, 상시 출력 규칙(i-have-adhd), models.json 예시 |
| `docs/` | 프롬프트 기준, 평가, 설계 기록 |

스킬은 33개를 배포합니다. `package.json`의 `pi.skills`에 기본 등록된 24개 중 5개(`code-review`·`pr`·`worklog`·`writing-for-agents`·`xiegent-setup`)만 모델의 스킬 설명 목록에 나오고, 나머지 19개는 `/<이름>`으로 직접 부르거나 역할이 필요할 때 읽습니다. 나머지 9개는 `/xiegent-setup`에서 선택 등록합니다. 기본 목록 밖의 스킬도 역할 지침이 파일을 직접 가리키면 읽을 수 있습니다.

자식 에이전트는 스킬 목록 없이 뜹니다. 대신 역할 프롬프트가 맞는 스킬을 절대 경로로 가리킵니다(debugger→diagnosing-bugs, backend·frontend→tdd, devops→pr, planner·reviewer→writing-for-agents, qa→device-qa, explore→caveman-explore, librarian→source-driven-development, designer→accessibility, security-reviewer→guard-runtime-input-review). 리드는 그 밖의 스킬을 지시문에 경로로 넣습니다.

보관한 스킬: review-page, check-my-project, visual-my-project, setup-project는 쓰는 일이 거의 없어 2026-11-17에 뺐고, flow-device-qa는 `skills/device-qa/flow.md`로 합쳤습니다. 되살리려면 `git checkout 9ff58c0 -- skills/<이름>`을 쓰고, 그 스킬 전용 시험도 같은 커밋에서 가져옵니다.

외부 스킬은 신뢰된 출처(예: `anthropics/skills`)에서만 가져오며, 원격 참조 대신 특정 커밋에 고정해 `skills/<name>/`로 복사합니다.
스킬 폴더 안에 원본 저장소 URL·고정 커밋 SHA·라이선스를 기록하고(필요 시 `NOTICE.md`에도 반영), `scripts/`가 있으면 반입 전에 스크립트 전문을 직접 읽고 검토합니다.
반입한 스킬도 `tests/skills-spec.test.mjs` 규격 검사를 통과해야 합니다.

서드파티 출처는 `NOTICE.md`에 정리했습니다.

## 라이선스 (License)

이 저장소는 [Apache License 2.0](LICENSE)(SPDX: `Apache-2.0`)으로 공개합니다. 저작권 표시는 [LICENSE](LICENSE)의 `Copyright (c) 2026 inhyoe (https://github.com/inhyoe)`입니다. 쉽게 말하면 이렇습니다.

- **되는 것**: 사용, 수정, 배포. 개인·단체·회사의 상업적 사용도 포함합니다.
- **지켜야 하는 것**: 복사본에는 [LICENSE](LICENSE)를 함께 둡니다. 파일을 고쳤으면 그 사실을 알리고, 기존의 저작권·특허·상표·출처 고지([NOTICE.md](NOTICE.md) 포함)는 그대로 둡니다.
- **상표**: 저작권자([inhyoe](https://github.com/inhyoe))의 이름이나 표장을, 작품의 출처를 설명하는 범위를 넘어 보증이나 홍보에 쓰지 않습니다.
- 이 설명은 요약일 뿐이고, 정확한 조건은 [LICENSE](LICENSE) 본문이 정합니다.

### 서드파티 자료

다른 프로젝트에서 가져온 자료는 원래 라이선스를 그대로 따르며, 이 저장소의 Apache-2.0으로 바꾸지 않았습니다. 파일별 목록은 [NOTICE.md](NOTICE.md)에 있습니다. MIT 전문은 NOTICE.md(ponytail, mattpocock/skills)와 일부 스킬 폴더의 `LICENSE.md`에 있고, 나머지는 각 원본 저장소의 라이선스를 따릅니다.

- **SUL-1.0**: [code-yeongyu/oh-my-openagent](https://github.com/code-yeongyu/oh-my-openagent)에서 가져온 에이전트 프롬프트(`explore`, `librarian`), `xiegent-task`·`visualize`의 설계. SUL-1.0은 재배포를 무료·비상업적 사용으로 제한합니다.
- **Apache-2.0**: [anthropics/skills](https://github.com/anthropics/skills), [google/elephant-goldfish-model](https://github.com/google/elephant-goldfish-model), [JuliusBrussee/caveman](https://github.com/JuliusBrussee/caveman)
- **MIT**: pi `examples/extensions/subagent`, [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent)(worktree 격리), pi-warden(Ryan Gapac), [ayghri/i-have-adhd](https://github.com/ayghri/i-have-adhd), [obra/superpowers](https://github.com/obra/superpowers), [github/spec-kit](https://github.com/github/spec-kit), [Fission-AI/OpenSpec](https://github.com/Fission-AI/OpenSpec), [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail), [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills), [addyosmani/web-quality-skills](https://github.com/addyosmani/web-quality-skills), [mattpocock/skills](https://github.com/mattpocock/skills)
