# 역할별 모델 표 (`config/role-model-table.json`)

orca-xiegent 사양서(2026-12-04, 소유자 승인) 1절의 표를 한 곳에 둔 데이터 파일입니다. pi 단독 모드(모드 A)와 Orca 워커(모드 B)가 같은 파일을 읽게 하려는 것입니다(사양서 1절, 4절).

**pi 단독 모드(모드 A)와 Orca 창 리드(모드 B)에서 이 표로 역할 자식의 모델을 고릅니다**(`extensions/xiegent-task/role-routing.ts`, 아래 "읽는 쪽이 지킬 것"; 모드 B는 `docs/specs/2026-12-05-quality-first-model-mapping-design.md` Requirement 3). 모드 C(Orca 워커)·D(봇)와 표가 라우팅하지 못하는 역할은 지금처럼 `config/xiegent-task.json`의 `agents`를 읽습니다. 사용자 덮어쓰기(`overlayDecidesRole`)가 역할을 정하면 모드 A·B 모두 그것이 이깁니다. 역할별 순서는 같은 사양서 Requirement 1의 표입니다(성능 우선, `taskTypes` 행은 고치지 않음). 모드 A 연결 PR은 모드 B·C·D의 자식 시작 인자(command, argv, cwd, env)를 바꾸지 않았고 main과 같음을 보였습니다.

## 2026-12-06 균형형 배치가 바꾼 것 (이 문서의 아래 설명보다 우선)

설계: `docs/specs/2026-12-06-balanced-model-mapping-agy-write-design.md`(사용자 승인). 아래 절들의 옛 순서·짝은 기록으로 두고, 지금 동작은 이 절이 정합니다.

| 항목 | 지금 |
|---|---|
| backend·debugger 어려운 일 | Astra → Max Opus → agy Opus. Opus:Astra 4:1 순번은 planner에만 남습니다 |
| backend·debugger 그 밖의 일 | agy Neon(쓰기) → Max Sonnet → agy Sonnet → Sol. agy 쓰기 자식(R2) 전에는 agy 후보를 `agy-write-not-enabled`로 건너뛰므로 실제 첫 모델은 Max Sonnet입니다 |
| frontend·designer | Max Sonnet → agy Sonnet(R2 전에는 건너뜀) |
| 리뷰 회사 짝 | Anthropic 구현 → Astra → agy Neon / OpenAI 구현 → agy Neon → Max Opus → agy Opus / Google 구현 → Astra → Max Opus → agy Opus. 다음 라운드도 실제 구현 모델의 회사로 다시 고릅니다. 구현과 같은 모델은 Max·agy 두 경로 모두 빠집니다(`canonicalModel`) |
| agy 리뷰어 | 빈 폴더가 아니라 리뷰할 저장소를 cwd로 읽기 전용 deny 설정으로 띄웁니다. 자동 리뷰의 `agy-no-repo-access` 제외는 없어졌습니다 |
| agy 한도 확인 | 모든 agy 후보는 실행 직전 `agy -p /usage --output-format json`을 빈 폴더·읽기 deny로 조회합니다. 그 모델 그룹의 5시간·주간 중 하나라도 25% 미만이면 `agy-usage-low`, 조회 실패면 `agy-usage-unavailable`로 건너뛰고 다음 후보로 갑니다(`extensions/xiegent-task/agy-usage.ts`) |
| 모델 표 | `agy-claude-opus-5-5`·`agy-claude-sonnet-5-5` 항목 추가, 각 항목에 `canonicalModel`·`pi.effortByUse`. Neon은 `pi.canEdit: true`(능력이지 쓰기 허가가 아님, 쓰기는 R2의 통과 목록이 정함) |
| 개인 `writing` category | 파일을 쓰는 category의 agy 대체 모델도 R2 전에는 `agy-write-not-enabled`로 건너뜁니다 |

## 2026-12-09 소유자 결정: 리뷰는 Opus 또는 Fable (이 문서의 아래 설명보다 우선)

소유자 지시("리뷰는 opus 혹은 fable"). 근거와 단위 B의 변경은 `plans/2026-12-09-adversarial-fixes.md`입니다. 리뷰어의 회사 짝 규칙이 품질을 높였다는 증거를 찾지 못했고(그 계획 문서의 측정), 아래 "회사 짝" 절의 Astra·Neon·DeepSeek 리뷰어와 OpenAI·Google 검증자는 이 결정으로 고르지 않게 됩니다. 아래 절들의 옛 짝은 기록으로 두고, 지금 동작은 이 절이 정합니다.

| 항목 | 지금 |
|---|---|
| reviewer·verifier 후보 | 표의 `reviewer`·`verifier`는 `hard`·`other` 모두 `claude-opus-5-5`, `claude-fable-5-2`뿐입니다. agy 모델(Neon, agy Opus)·OpenAI 모델·DeepSeek은 리뷰어도 검증자도 되지 않습니다. `role-routing.ts`의 순서 규칙(`REVIEWER_INDEPENDENT` 등)은 이 목록에 든 id만 후보로 씁니다 |
| 리뷰어 | Sonnet 구현 → Opus, Opus가 한도면 Fable. Opus 구현 → Fable. Astra·Neon 구현 → Opus, Opus가 한도면 Fable(`REVIEWER_INDEPENDENT`의 `openai`·`google`에 Opus 바로 뒤로 Fable을 넣음) |
| 둘 다 못 쓸 때 | `No usable reviewer`(NO_REVIEWER) 오류입니다. DeepSeek도 설정의 Sonnet도 대신하지 않습니다 |
| verifier | 구현 모델과 리뷰어 모델을 후보에서 뺍니다(같은 모델의 다른 계정·agy 경로 포함, `canonicalModel` 기준). Sonnet 구현 + Opus 리뷰어 → Fable, Sonnet 구현 + Fable 리뷰어 → Opus. Opus 구현 + Fable 리뷰어 → 후보 없음 |
| verifier 후보 없음 | `pickReviewModel`이 `noCandidate`를 달아 실패하고 `routeReview`가 `null`을 돌려줍니다. 리드가 `reviewer_model`로 부르면 `No usable reviewer`로 거절하고, 자동 재확인은 기록되는 경로(리뷰어의 새 읽기 전용 세션, `독립성 낮음`)로 가며, `resume`은 같은 거절을 크래시 없이 냅니다. 이전에는 표 실패가 조용한 대체였습니다(`agents.reviewer` 매핑의 Opus·Sonnet). 그 밖의 verifier 실패(표에 없는 구현 모델 등)는 지금처럼 매핑으로 돌아갑니다 |
| 독립성 낮음 | Opus·Fable은 둘 다 Anthropic이라 Anthropic 구현의 리뷰어는 같은 회사로 `독립성 낮음`이 로그에 남습니다. 이 지시의 결과입니다 |
| 줄어드는 것 | #93의 다른 회사 리뷰어 둘 동시 판정에서 두 번째 리뷰어를 `독립성 낮음`으로 고르지 않게 되어 리뷰가 1회로 줄 수 있습니다 |
| 시험 | 결정 전 표를 `tests/fixtures/role-model-table.before-opus-fable.json`에 고정했습니다. 회사 짝 동작 자체가 주제인 시험은 그 표를 읽고, 저장소 표는 `tests/reviewer-opus-fable*.test.mjs`와 `tests/role-model-table.test.mjs`가 새 값으로 시험합니다 |

## 들어 있는 것

| 칸 | 사양서 | 내용 |
|---|---|---|
| `roles` | 1-1, 1-2 | 역할 12개(planner, backend, debugger, reviewer, verifier, security-reviewer, frontend, designer, explore, librarian, devops, qa). 역할마다 `cli`, 어려운 일 순서 `hard`, 그 밖의 일 순서 `other`, `effort` 규칙 |
| `taskTypes` | 1-3 | 작업 유형 10개와 유형별 첫 후보 `first`, 피할 것 `avoid`(사양서 문구 그대로). 근거(강점) 칸은 사양서 1-3절에 두고 옮기지 않았습니다 |
| `handoff` | 1-3 | 다음 순서로 넘기는 때, 같은 회사 안의 계정 순서, 커밋 뒤 회사 고정, PR 본문의 `구현 모델:` 줄 |
| `models` | 1-1, 1-2, 4 | 모델 id 9개. 모델마다 회사, 워커 CLI, pi가 부르는 이름과 pi 자식이 파일을 고칠 수 있는지(`pi.canEdit`) |

모델 id는 실제 id입니다: `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-fable-5-2`, `gemini-4-neon`, `gemini-4-hydrogen`, `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `deepseek-v4.1-flash-fast`. `tests/role-model-table.test.mjs`가 이 목록과 대조하므로 오타는 시험에서 걸립니다. Anthropic과 DeepSeek의 pi 이름은 `config/xiegent-task.json`이 이미 쓰는 id와도 대조합니다.

## 형식과 이유

- **JSON입니다.** 읽는 쪽이 `JSON.parse` 하나로 읽습니다. orca-xiegent의 `pick`은 xiegent-pi의 고정 커밋에서 이 파일을 `git show <커밋>:config/role-model-table.json`으로 가져올 수 있고, 파서나 TypeScript 실행이 필요 없습니다. `config/xiegent-task.json`과 같은 형식이라 pi의 다른 설정 파일과 어긋나지 않습니다. 사람이 읽을 설명은 파일 맨 위 `_comment`와 이 문서에 있습니다.
- **이름이 `role-models.json`이 아닌 이유.** xiegent-agy에 이미 `config/role-models.json`(역할→등급 pro/flash)이 있고 `parity/manifest.json`의 `config-role-models` 항목이 그 파일을 가리킵니다. 내용이 다른 같은 이름을 두면 두 저장소를 대조할 때와 이식할 때 헷갈립니다.
- **`version`** 은 형식이 바뀔 때만 올립니다(지금 1). `pick`은 모르는 버전을 거부해야 합니다.
- **순서 있는 역할과 회사 짝 역할.** `selection`이 없으면 `hard`/`other`는 순서이고 첫 항목이 첫 후보입니다. `reviewer`와 `verifier`는 `selection: "company-pair"`: 목록은 후보 모음이고 순서가 아닙니다. 구현 모델의 회사를 보고 사양서 2절이 정합니다. 2절의 회사 짝은 아래 "실행 중 한도(429)와 회사 짝"에서 `role-routing.ts`가 읽습니다.
- **`effort`.** `{ "rule": "fixed", "value": "xhigh" }`는 고정(planner·reviewer·verifier·security-reviewer), `{ "rule": "jev" }`는 Jev가 작업마다 정합니다. max는 쓰지 않습니다(팀 규칙 3절).
- **`pi.ref`와 `pi.canEdit`.** pi가 직접 부르는 이름입니다. Google 모델은 `agy/<이름>`이고 수정하지 않은 `agy -p` headless로만 부르므로 읽기 전용입니다(`canEdit: false`, 사양서 4절). 그래서 사양서 4-A(pi 단독의 backend 어려운 일은 Astra)가 "순서에서 `canEdit`인 첫 모델"로 표 조회만으로 나옵니다. `config/xiegent-task.json`의 agy 이름에는 effort가 붙습니다(`agy/gemini-4-neon-xhigh`). 표의 `ref`는 effort 앞부분까지입니다.

## 읽는 쪽이 지킬 것

1. 표에 없는 역할은 거부합니다. 기본값으로 돌리지 않습니다. 역할과 모델 이름은 객체의 자기 속성으로만 찾습니다(`__proto__`, `constructor`가 역할로 읽히면 안 됩니다).
2. Jev 단계가 비었거나 `hard`/`other`가 아니면 거부합니다. "hard가 아님"으로 읽어 싼 모델로 보내지 않습니다. 어느 Jev 단계를 hard로 볼지는 읽는 쪽(`pick`)이 정합니다. 팀 규칙 3·4절에서 5~7단계가 Opus·Neon·Astra 단계입니다.
3. 작업 유형이 맞으면 그 행의 `first`가 역할 순서보다 앞섭니다(사양서 1-3: 1-2절 순서는 맞는 유형이 없을 때의 기본값).
4. `handoff.nextInOrder`에 따라 회사 한도, 계정 문제, 수정 전의 재시도 가능한 일반 오류 때 다음 모델로 넘깁니다. 같은 모델의 다른 계정이 먼저입니다. 커밋 뒤에는 회사를 바꾸지 않고, 같은 회사 후보가 더 없으면 멈춥니다.
5. 표에 없는 임시 규칙은 표가 아닌 운영에서 적용합니다. 예: 팀 규칙 0절 "임시"(Codex 훅 등록 전에는 OpenAI 후보를 건너뜀)는 표에 넣지 않았습니다.
6. 사용자가 설치본으로 덮는 표(`~/.pi/agent/role-model-table.json`)는 배포 표의 복사본이 아니라 그 위에 얹는 차이입니다. pi의 읽는 쪽은 합친 표를 읽고, 합치는 규칙과 깨진 파일의 처리는 아래 "사용자 표·설정 합치기"에 있습니다.

## pi 단독(모드 A)의 읽는 쪽 (`role-routing.ts`)

`classifyExecutionMode`가 A일 때만 `task`의 `subagent_type` 역할 자식에 적용합니다. 어디서든 "아니오"면 지금의 `xiegent-task.json` 매핑 그대로 띄웁니다. 모델을 부르지 않고, 환경변수 seam 없이 표 글·로그인 확인·사용자 설정을 인자로 받습니다.

- **어려운 일(hard)** 은 `task`의 선택 인자 `hard: true`로 정합니다. 없거나 `true`가 아닌 값이면 `other` 순서입니다. 도구 설명에 사양서 1-3절 기준을 적었습니다(여러 파일 정합·큰 코드 읽기, 알고리즘·성능, 가드·보안·재시도, 긴 세션, 가끔 나는·동시성 버그). 표의 `taskTypes`는 쓰지 않았습니다. 유형을 가리는 인자가 하나 더 필요하고, `first`가 역할 순서보다 앞서는 규칙까지 옮겨야 해서 불리언 하나보다 복잡합니다.
- **순서와 건너뛰기.** 그 역할의 순서를 앞에서부터 보고 첫 사용 가능 모델을 씁니다. 건너뛰는 것: (a) 표에 없는 모델 id, (b) `pi.canEdit: false`인 agy 모델(headless 자식은 bash와 저장소가 없어 역할 자식에 맞지 않음; agy는 `multimodal`·`cross-review` 카테고리로만), (c) pi 카탈로그에 없는 모델(`unknown-model`), 로그인·키가 없는 공급자(`no-login`), 또는 구독 OAuth 없이 API 키만 있는 `openai` 후보와 계정 훅이 구독 전용으로 정한 provider의 후보(`no-subscription`). 후보가 없거나 순서가 비면 매핑으로 돌아갑니다.
- **로그인 확인과 카탈로그 전제.** pi 확장 API의 `ctx.modelRegistry`를 씁니다(네트워크 호출 없음). 계정 훅(`extensions/xiegent-task/account-hooks.ts`, 선택)이 등록돼 있으면 spawn 직전과 같은 규칙으로 후보를 리드의 계정으로 옮긴 뒤 `find(provider, id)`(메모리의 카탈로그)와 `hasConfiguredAuth(model)`(저장된 로그인·키·환경변수)을 확인하고, 같은 회사의 다른 계정 중 하나가 구독(OAuth)으로 로그인돼 있으면 기본 계정에 로그인이 없어도 후보로 씁니다(`XIEGENT_TASK_FOLLOW_SUBS=off`면 기본 계정만 봅니다). 훅이 없으면 표의 pi 이름 그대로 확인합니다. `openai` 후보(와 훅이 구독 전용으로 정한 provider)는 `isUsingOAuth(model)`이 참(`/login openai` 등 ChatGPT 구독)일 때만 쓰고, 환경변수 `OPENAI_API_KEY`나 저장된 API 키만 있거나 `isUsingOAuth`가 없는 구버전·stub이면 `no-subscription`으로 건너뜁니다(Anthropic 등 다른 공급자의 인증 판단은 그대로). 패키지 표(`config/role-model-table.json`)에는 OpenAI 모델(`gpt-6.2-astra`·`gpt-6.2-sol`·`gpt-6.1-terra`)의 pi 이름이 없어 pi는 이들을 `not-in-table`로 건너뜁니다. `~/.pi/agent/role-model-table.json`(같은 형식)은 패키지 표 위에 얹는 차이로 읽으므로 OpenAI 모델의 pi 이름만 적은 파일로도 라우팅됩니다(아래 "사용자 표·설정 합치기"). 또한 pi 1.5.0 내장 카탈로그에는 `gpt-6.2-astra`·`gpt-6.2-sol`이 없으므로 원격 카탈로그 갱신(`pi update --models`)이나 `models.json`으로 카탈로그가 그 id를 알고 있어야 합니다. 모르면 로그인했더라도 `unknown-model`로 건너뛰어 Opus·Sonnet으로 남습니다. `find`나 `hasConfiguredAuth`가 없는 pi(구버전, 시험 stub)면 라우팅하지 않습니다.
- **effort.** `fixed`는 그 값(planner·reviewer·verifier·security-reviewer xhigh)으로 고정되어 난이도 라우팅(Jev)이 덮어쓰지 않습니다(`jev`는 표가 정하지 않으므로 역할의 설정 값 `agents.<role>.thinking`을 두고 난이도 라우팅이 덮음). 명시 `thinking` 인자와 상한(`capThinking`)은 그대로 적용됩니다.
- **대체(fallback).** 표로 고른 자식은 재시도 가능한 일반 오류(종료 1 등)에도 표의 다음 후보를 먼저 씁니다. 커밋 전에 표 후보가 소진됐을 때만 설정의 `agents.<role>.fallback`을 씁니다.
- **reviewer·verifier**는 `selection: "company-pair"`라 순서로 고르지 않습니다. `task`에 `impl_model`(구현 모델)을 주면 아래 "회사 짝"으로 고르고, 주지 않으면 지금처럼 매핑을 씁니다.
- **overlay.** 사용자의 `~/.pi/agent/xiegent-task.json`이 그 역할의 model·thinking·fallback·panel·route를 배포 파일(`config/xiegent-task.json`)과 다르게 정했으면 사용자 설정이 이깁니다. 사용자 파일에 그 역할이 없거나 배포 파일과 같게 적혀 있으면 사용자 지정이 아닙니다(아래 "사용자 표·설정 합치기").
- **사용자 표·설정 합치기 (2026-12-09).** 설치본 `~/.pi/agent/role-model-table.json`과 `xiegent-task.json`은 배포 파일의 통째 복사본이 아니라 배포 파일 위에 얹는 차이입니다(`extensions/shared/config-overlay.ts`). 둘 다 같은 규칙입니다.
  - 합치기: 객체는 키별로 재귀로 합치고, 스칼라·`null`은 사용자 값이 이기며, 배열은 이어 붙이지 않고 사용자 배열로 바꿉니다. 사용자 파일이 정한 키는 그대로 이기고 적지 않은 키는 배포 값을 따라갑니다(예: 표의 reviewer `effort`는 `fixed xhigh`). `__proto__`·`constructor` 같은 키는 값으로만 읽고 프로토타입을 건드리지 않습니다.
  - 표(`loadMergedRoleModelTable`, `role-routing.ts`): 사용자 표가 없거나 읽을 수 없거나 JSON이 깨졌으면 배포 표만 씁니다(경고 없음, 예전과 같음). 합친 결과가 모양 규칙(`version` 1, `models`·`roles` 객체)을 어겨도(배열, 버전 불일치 등) 배포 표만 씁니다. 배포 표를 읽을 수 없을 때는 온전한 사용자 표는 그대로 쓰고, 부분 표는 배포 표의 경고를 돌려줍니다.
  - 설정(`index.ts`의 `loadConfig`): 사용자 파일이 있을 때만 배포 `config/xiegent-task.json` 위에 합칩니다. 없으면 예전처럼 기본값만이고, 깨졌으면 예전처럼 오류와 기본값입니다. `agents.<역할>` 항목만 합치지 않고 사용자 항목이 그 역할을 통째로 바꿉니다. 그래서 `overlayDecidesRole`(고치지 않음)은 합친 `agents`를 받아도 답이 같고, 호출부도 그대로입니다. 사용자 파일에 `providerPackages`만 있으면 모든 역할이 배포 매핑을 쓰고 표 라우팅이 됩니다. 배포 파일이 없으면(`extensions/`만 복사한 경우) 사용자 파일만 읽고, 있는데 읽을 수 없으면 경고 한 줄과 함께 사용자 파일만 읽습니다.
  - 경고: 사용자 파일이 배포 값을 덮은 경로(배포에 있던 값과 다른 값, 12개까지)를 `xiegent-task.json overrides shipped values: agents.backend, maxConcurrent` 같은 한 줄로 세션 시작 때 알립니다. 더한 키와 같은 값, `_comment`는 넣지 않습니다.
  - 로그인 누락 알림(`login-notice.ts`)도 같은 합친 `agents`에서 공급자를 읽습니다.
- **표 파일이 없거나 깨진 경우**(JSON 오류, 버전 불일치) 매핑으로 띄우고 경고를 세션당 한 번 남깁니다. 역할이 표에 없거나 항목 모양이 틀린 역할만 매핑으로 돌아가고 나머지는 라우팅합니다.
- **로그 한 줄** (`XIEGENT_ROUTE_LOG=0`이면 끔): `role-model backend (hard): openai/gpt-6.2-astra; skipped gemini-4-neon: agy-read-only`.

## 실행 중 한도(429)와 회사 짝 (`role-routing.ts` `nextOnLimit`·`pickReviewModel`, `retry.ts`)

모드 A·B에서 표로 모델을 고른 역할 자식에만 적용합니다(모드 C·D와 표가 라우팅하지 못한 역할은 `limitRoute`가 없어 옛 동작 그대로입니다). 모델을 부르지 않는 결정 규칙이고, 시험은 가짜 자식·가짜 레지스트리로 합니다.

**한도 때 다음 후보 (사양서 1-3절, `handoff`)**
- 한도로 보는 것은 `retry.ts`의 `limitKind`가 읽는 오류입니다(429, rate limit, `rate_limit_exceeded`, quota, `usage_limit_reached`/`usageLimitReached`, `RESOURCE_EXHAUSTED`, too many requests 등, 대소문자 무관). 키 거부·접근 거부도 같은 길을 탑니다. `agy` 자식의 한도 실패도 `runAgyChild`가 `limitKind`로 판정해 `rests`에 등록하고 `nextOnLimit`을 탑니다.
- 자식이 한도로 끝나면 그 역할 순서에서 **현재 모델 다음의 사용 가능한 후보**로 다시 띄웁니다. 이미 한도로 쉬는 모델(`rests`)은 같은 세션의 다음 작업(`routeRole`·`routeReview`·`runWithRetry`)에서도 건너뛰고, 이미 쓴 모델로 되돌아가지 않아 무한 반복이 없습니다. 넘긴 이유는 상태 항목과 경로 로그 한 줄로 남깁니다.
- **커밋 전 표 소진 시 설정 `fallback`:** 커밋 전에 역할 표에 남은 후보가 없으면(단일 후보 역할 `planner`·`explore` 등 포함) `config/xiegent-task.json`의 설정 `fallback` 체인으로 넘기고 넘긴 이유(회사가 바뀌면 그 사실, 리뷰어·검증자에서 구현·리뷰어 회사와 같아지면 `독립성 낮음`)를 한 줄 남깁니다. 설정 `fallback`도 없거나 모두 한도이면 멈춥니다.
- **커밋이 생긴 뒤에는 회사를 바꾸지 않습니다.** 자식 작업 폴더의 git HEAD를 비동기로 시도 전후에 조회(`gitHeadOf`)하고, HEAD가 달라지면 `git rev-list <전>..<후>`(`gitHasNewCommits`)로 실제 새 커밋이 생겼는지 판정합니다(브랜치만 조상 커밋으로 바꾼 경우는 커밋으로 치지 않음). 시도 뒤 HEAD·rev-list 조회가 실패하면 한 번 더 보고, 그래도 실패하면 커밋으로 단정하지 않고 `커밋 여부 확인 불가`로 멈추고 알립니다. 한도와 커밋이 같은 시도에서 일어나도 커밋으로 치며 한 번 커밋이 있으면 이후 시도에서도 유지합니다. 이때 **역할 표 안의 같은 회사 다음 후보가 있으면 그것**으로 넘기고(설정 `fallback`은 커밋 뒤에는 쓰지 않음), **없으면 멈추고** 오류 끝에 "사람이 정하라"는 줄을 붙입니다. 같은 회사의 다른 *계정*으로 바꾸기는 계정 훅(`account-hooks.ts`, 선택)이 하며, 넘길 후보·fallback에도 같은 훅을 적용합니다.
- **계정 번갈아 쓰기 (선택, 계정 훅).** 계정 훅이 등록돼 있으면 표가 고른 모델과 `limitRoute` 후보를 같은 회사의 구독 계정들로 펼칠 수 있습니다(`spreadChain`). 한도가 걸리면 같은 모델의 다음 계정이 먼저이고, 같은 회사라서 커밋 뒤에도 넘어갑니다. 후보의 계정 하나가 쉬어도 다른 계정이 쉬지 않으면 그 후보는 `limit-rest`로 건너뛰지 않습니다. 훅이 없으면 계정 하나로 동작합니다.
- 커밋을 알 수 없는 비-git 폴더는 커밋 없음으로 봅니다. 같은 폴더에서 리드가 새 커밋을 만들어도 `rev-list`가 비지 않으므로 그 경우는 커밋으로 쳐서 회사를 바꾸지 않는 쪽(안전한 쪽)으로 틀립니다.
- 한도가 아닌 일반 오류는 모델을 쉬게 하지 않습니다. 시간 초과나 수정 뒤 오류면 멈춥니다. 수정 전에는 같은 모델의 다른 계정이 먼저이며 재시도 횟수를 쓰지 않습니다. 그 뒤에는 남은 재시도 횟수 안에서 표 순서와 커밋 뒤 회사 제한을 따릅니다. 설정 대체나 `독립성 낮음` 후보로 넘기면 그 사실을 기록합니다. agy의 일반 오류는 기존 재시도 경로를 유지합니다.

**회사 짝 (사양서 2-1절, Requirement 2-A)**
- `task`의 선택 인자 `impl_model`(PR 본문 "구현 모델:" 줄의 모델, 표 id나 pi 이름, agy는 effort 접미사 허용)을 `subagent_type: reviewer`와 함께 주면 리뷰어를 구현 회사와 다른 회사에서 고릅니다. `reviewer_model`도 함께 주면 같은 자식이 검증자가 되어 구현·리뷰어와 또 다른 세 번째 회사에서 고릅니다. 자동 리뷰 루프의 리뷰어는 구현 자식의 모델을 `impl_model`로 넘깁니다.
- 짝: Google 구현 → 리뷰어 Opus, 검증자 OpenAI(어려운 일 Astra, 그 밖 Sol). OpenAI 구현 → Opus, Neon. Anthropic 구현 → Astra, Neon. Claude가 한도라 쉬는 중이면 리뷰어와 검증자 회사를 맞바꿔 세 회사가 서로 다름을 지킵니다. 후보 모델은 표의 `reviewer`·`verifier` 목록에서 회사로 거릅니다. 짝 표 자체는 `role-routing.ts`의 `REVIEW_PAIRS`에 사양서 2-1절 그대로 있습니다. 2026-12-09 이후에는 표의 후보 목록이 Opus·Fable뿐이라 이 짝은 그 둘 안에서만 갈립니다(위 "2026-12-09 소유자 결정"). 검증자는 구현 모델과 리뷰어 모델을 후보에서 뺍니다.
- 모드 A에서 agy(Neon)는 수정하지 않은 `agy -p` headless, 읽기 전용 자식으로만 부릅니다(`agy/gemini-4-neon-xhigh`, 설정의 cross-review와 같은 이름). 저장소를 못 보고 `command(*)`가 막혀 있으므로 수동 호출에서는 지시서에 필요한 내용을 넣어야 합니다. **자동 리뷰 루프(`buildReviewerSpec`)** 는 `git diff --stat`만 중계하고 리뷰어가 저장소 파일을 직접 읽어 검증해야 하므로 빈 폴더 `agy`를 제외(`agy-no-repo-access`)하고 저장소 `cwd`의 `pi` 리뷰어(다른 회사 우선, 없으면 `독립성 낮음`)를 고릅니다.
- **독립성 낮음.** 구현 모델이 표에 없거나, 독립 회사 후보가 로그인이 없거나 한도로 쉬거나, 리뷰어 회사가 구현과 같거나 알 수 없으면 이미 쓴 회사로 내려가고 로그에 `독립성 낮음: <이유>`를 남깁니다. 고를 모델이 하나도 없거나 구현 모델을 알 수 없으면 지금 매핑으로 돌아가고 같은 말을 남깁니다.
- 리뷰어·검증자 자식이 한도를 만나면(`agy` 포함) 독립 회사 후보를 먼저, `독립성 낮음` 후보(및 설정 `fallback`)를 마지막에 넘기며(`low`로 표시, 넘길 때 `독립성 낮음`을 로그에 남김), `reviewer` 세션을 `resume`할 때는 처음 고른 회사 짝 모델을 유지하고 권한 상실 등으로 모델이 바뀌면 `독립성 낮음`을 남깁니다.
- 소유자가 `~/.pi/agent/xiegent-task.json`에 reviewer를 정했으면 그것이 이깁니다(overlay).


## 사양서와 팀 규칙이 다른 곳

사양서를 따랐습니다.

- (2026-12-05 성능 우선 사양서 Requirement 1이 아래 12-04 순서를 바꿨습니다. 아래는 그 전 기록입니다.)
- **debugger 어려운 일.** 사양서 1-2절은 Neon → Astra → Opus("12-04 근거로 고침")이고 팀 규칙 0절도 같습니다. 사양서 9절 "소유자가 정할 것"의 제안(debugger 어려운 일 Opus)은 1-2절이 고치기 전의 제안이라 따르지 않았습니다.
- 나머지 역할(planner, backend, frontend·designer, security-reviewer, explore 등)은 사양서 1절과 팀 규칙 0절이 같았습니다.
- 팀 규칙 4절의 옛 문장(구현은 Claude와 agy에 나눔)은 0절이 앞서므로 반영하지 않았습니다.

## 지금 pi 설정과의 차이

표는 목표이고 `config/xiegent-task.json`이 지금의 실제 라우팅입니다. 이 PR은 후자를 바꾸지 않습니다.

| 역할 | 표(사양서 1절) | 지금 `config/xiegent-task.json` |
|---|---|---|
| planner | 어려운 일 Opus → Astra, 그 밖 Sonnet → Opus, xhigh 고정 | Opus 5.5 xhigh, 대체 Sonnet 5.5 |
| backend | 어려운 일 Opus → Astra, 그 밖 Sonnet → Sol | Opus 5.5 xhigh, 대체 Sonnet 5.5 |
| debugger | 어려운 일 Opus → Astra, 그 밖 Sonnet → Sol | Opus 5.5 xhigh, 대체 Sonnet 5.5 |
| reviewer | 2026-12-09 이후 Opus 또는 Fable만(회사 짝 순서는 그 안에서). 그 전에는 회사 짝(사양서 2절) | Opus 5.5 xhigh, 대체 Sonnet 5.5 |
| verifier | 2026-12-09 이후 Opus 또는 Fable 중 구현·리뷰어 모델이 아닌 것, 없으면 거절 | 없음(표로만 고름) |
| security-reviewer | Fable 5.2, 대체 Opus, xhigh | 같음 |
| frontend, designer | Sonnet 5.5, effort는 Jev | Sonnet 5.5 xhigh 고정 |
| explore, librarian, qa | DeepSeek → Sonnet, effort는 Jev | DeepSeek, thinking이 역할마다 고정 |
| devops | Terra → Sonnet → DeepSeek, effort는 Jev | DeepSeek xhigh, 대체 Sonnet 5.5 |

## OpenAI(Codex 구독) 확인 (사양서 4절, 8절 "미확인"의 답)

pi가 ChatGPT(Codex) 구독 계정으로 `gpt-6.2-sol`·`gpt-6.2-astra`를 부를 수 있는지 pi 공식 문서(`@earendil-works/pi-coding-agent`·`@earendil-works/pi-ai` 1.5.0 npm 패키지, 저장소 <https://github.com/earendil-works/pi>)로 확인했습니다. 팀 규칙 4-1절에 따라 실제로 부르지는 않았습니다.

**결론: 로그인 경로와 모델 이름은 문서와 코드로 확인했습니다(된다). 구독 계정이 `gpt-6.2-*` 모델을 실제로 받아 주는지는 문서에 없고 부르지 않았으므로 미확인입니다.**

근거(줄 번호는 1.5.0 패키지 파일 기준):

- `pi-ai/README.md:1791` OAuth 공급자 목록: "**OpenAI** (Sign in with ChatGPT: uses the ChatGPT subscription with the OpenAI API)".
- `pi-ai/README.md:1872`: "OpenAI Codex (legacy): Superseded by Sign in with ChatGPT on the OpenAI provider." `pi-coding-agent/CHANGELOG.md:550`: "Use a ChatGPT subscription with the OpenAI provider through `/login openai`."
- `pi-coding-agent/docs/models.md:3`: 내장 공급자는 `/login`으로 시작하고, 모델 설정 파일은 pi에 없는 공급자나 endpoint에만 씁니다. 그래서 `config/models.example.json`에 `openai`를 넣지 않았습니다(넣을 필요가 없고, 기존 시험이 그 파일에 openai가 없다고 단언합니다).
- `pi-ai/dist/providers/openai.js`(공급자 정의): `openai` 공급자에 `oauth`(`name: "OpenAI (ChatGPT subscription)"`, `isSubscription: true`, `loginLabel: "Sign in with ChatGPT"`)와 Responses API가 있습니다. OAuth 로그인일 때 모델 목록에서 빼는 것은 classifier 모델뿐입니다(`filterAllModels`).
- 모델 이름: 1.5.0에 묶인 카탈로그(`pi-ai/dist/providers/data/openai.json`)에는 `gpt-6.1-sol`, `gpt-6-astra`까지 있고 `gpt-6.2-*`가 없습니다. pi는 pi.dev의 새 카탈로그를 덮어씌우며(`docs/models.md:15`, `pi update --models`), live pi의 카탈로그 캐시(2026-12-03, 읽기만 함)에는 `openai/gpt-6.2-sol`, `openai/gpt-6.2-astra`가 `openai-responses` API로 있습니다. pi 1.7.0에서는 로그인한 ChatGPT Codex 구독 계정마다 `gpt-6.2-astra`·`gpt-6.2-sol`이 뜹니다(2026-12-05 `pi-bolt --list-models gpt-6.2`). 패키지 표에는 이 모델들의 pi 이름을 두지 않았고, 쓰려면 `~/.pi/agent/role-model-table.json`에 `models.<id>.pi`로 pi 이름을 적습니다(회사는 `openai`). 그 파일은 배포 표 위의 차이로 읽으므로 이 이름들만 적어도 됩니다.

미확인과 주의:

- 구독이 모델별로 허용되는지는 문서에 없습니다. 목록에 있어도 ChatGPT 계정에서 실패하는 모델이 있었습니다(`pi-coding-agent/CHANGELOG.md:166`: Codex(legacy) 공급자가 내놓던 `gpt-5.5`는 ChatGPT 계정에서 항상 실패해 뺌).
- 묶인 카탈로그에 `gpt-6.2-*`가 없으므로 새 설치는 카탈로그를 먼저 갱신해야 합니다(`pi update --models`).
- 쓰려면 사용자가 pi에서 `/login openai` → "Sign in with ChatGPT"로 로그인합니다. 옛 Codex 로그인(legacy)은 묶인 카탈로그에 `gpt-6.1-sol`, `gpt-6-astra`까지만 있습니다. 이 PR은 live `~/.pi` 설정을 쓰지 않았습니다.

## 바꿀 때

사양서 1절이 바뀌면 표, `tests/role-model-table.test.mjs`의 `SPEC_1_1`·`SPEC_1_3`(사양서 문구에서 옮긴 기준값), 이 문서를 같은 PR에서 함께 고칩니다. 모델 id를 추가하면 시험의 `KNOWN_MODEL_IDS`도 늘립니다.
