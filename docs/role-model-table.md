# 역할별 모델 표 (`config/role-model-table.json`)

> 이 문서가 가리키는 `docs/specs/`와 `plans/`의 파일은 공개 저장소에 없는 비공개 설계 문서입니다.

orca-xiegent 사양서(2026-12-04, 소유자 승인) 1절의 표를 한 곳에 둔 데이터 파일입니다. pi 단독 모드(모드 A)와 Orca 워커(모드 B)가 같은 파일을 읽게 하려는 것입니다(사양서 1절, 4절).

**pi 단독 모드(모드 A)와 Orca 창 리드(모드 B)에서 이 표로 역할 자식의 모델을 고릅니다**(`extensions/xiegent-task/role-routing.ts`, 아래 "읽는 쪽이 지킬 것"; 모드 B는 `docs/specs/2026-12-05-quality-first-model-mapping-design.md` Requirement 3). 모드 C(Orca 워커)·D(봇)와 표가 라우팅하지 못하는 역할은 지금처럼 `config/xiegent-task.json`의 `agents`를 읽습니다. 사용자 덮어쓰기(`overlayDecidesRole`)가 역할을 정하면 모드 A·B 모두 그것이 이깁니다. 역할별 순서는 같은 사양서 Requirement 1의 표입니다(성능 우선, `taskTypes` 행은 고치지 않음). 모드 A 연결 PR은 모드 B·C·D의 자식 시작 인자(command, argv, cwd, env)를 바꾸지 않았고 main과 같음을 보였습니다.

## 2026-12-22 소유자 요청: Neon 한도·시작 실패 때 agy Neon (아래의 "agy는 `multimodal` 전용" 설명보다 우선)

네이티브 Neon(`google-ai-ultra/gemini-4-neon`)의 사용량이 다 되거나 시작에 실패하면 다른 회사로 넘기기 전에 같은 Neon을 공식 headless Antigravity CLI로 실행합니다. 한도는 `agy -p /usage`로 조회하고, 작업 프롬프트는 `--input-format stream-json`으로 표준 입력에 보냅니다. 표의 `agy-gemini-4-neon`(`canonicalModel: gemini-4-neon`)이 그 경로이며 어느 역할 목록에도 적지 않습니다. `role-routing.ts`의 `AGY_TWIN`이 Neon 바로 뒤에 넣습니다.

- **코딩 역할:** Neon 차례의 후보는 Neon → agy Neon(`medium`) → Sol → Sonnet입니다. Neon이 한도로 쉬면(`limit-rest`) agy Neon이 Neon의 순번을 받아 Sol과 1:1을 지킵니다. 쓰기 통과 목록과 파일 범위(`files`)가 허용할 때만 들어가고, 고를 때 Neon이 한도가 아닌 이유(로그인 없음 등)로 빠졌으면 넣지 않습니다.
- **reviewer·verifier:** 목록에 `gemini-4-neon`이 있으면 agy Neon(`xhigh`)이 같은 규칙으로 바로 뒤에 섭니다. 회사, `low`, 같은 모델 제외는 Neon을 따릅니다. `final_review: true` 리뷰어에는 agy 후보를 넣지 않습니다(표에서는 `agy-final-review`, 개인 매핑에서도 agy를 빼고 남은 후보가 없으면 거절). agy의 PASS는 최종 확인으로 받지 않기 때문입니다.
- **수정 뒤 인계:** 자식이 파일을 고쳤을 수 있으면 agy 쓰기 후보를 건너뛰고 그다음 후보로 넘깁니다. agy 쓰기 클론은 HEAD에서 만들어져 커밋하지 않은 수정이 없기 때문입니다. agy 리뷰어는 실제 저장소를 읽거나 자동 수정 시 미커밋 변경까지 담은 스냅샷을 쓰므로 그대로 씁니다.
- **`cross-review` 범주:** 대체 순서는 agy Neon(`agy/gemini-4-neon-xhigh`) → DeepSeek입니다. agy 자식은 리뷰할 저장소를 읽기 전용으로 읽고 명령은 실행하지 못합니다. 첫 줄 PASS/FAIL은 요구하지 않습니다.

## 2026-12-11 소유자 결정: 코딩 네 역할은 Sol ↔ Neon 교대, 대체 Sonnet; 리뷰어는 Opus → Astra → Neon 같은 비율 순번 (이 문서의 아래 설명보다 우선)

소유자 지시("코딩 에이전트에 astra나 opus같은 고급 모델을 넣고싶지 않아", "리뷰어는 Opus Astra Neon 고정하고, thinking은 xhigh~high로", 순서 "Opus-> Astra -> Neon", "frontend, designer 는 sonnet 고정", 어려운 explore·librarian·qa는 "Terra max", "opus 나 astra 는 max thinking 안쓸거야"). 아래 2026-12-06·2026-12-09 절과 그 아래 옛 순서·짝은 기록으로 두고, 지금 동작은 이 절이 정합니다.

| 항목 | 지금 |
|---|---|
| 코딩 역할 원칙 | 코딩 에이전트(planner·backend·debugger·devops·frontend·designer·explore·librarian·qa)에는 Opus·Astra와 agy 모델(`agy-claude-*`)을 넣지 않습니다(2026-12-22부터 agy Neon만 Neon의 대체 경로로 씀, 위 절). Neon·Sonnet·Sol·Terra·DeepSeek만 씁니다 |
| 모델별 thinking(`effort.byModel`) | 고른 모델의 `byModel[id]`가 역할의 `effort`를 대신합니다. `{ "value": "max" }`는 고정, `{ "min", "max" }`는 Jev 수준을 그 범위로 자릅니다. 알 수 없는 단어나 min > max인 항목, 표에 없는 모델 키는 무시하고 역할의 `effort`를 씁니다. Opus·Astra는 어디서도 max가 되지 않습니다(표에 max가 있어도 xhigh로 바뀜, `role-routing.ts`의 `NO_MAX_MODELS`) |
| backend·debugger·planner·devops | hard·other 구분 없이 역할마다 새 하위 작업은 Sol ↔ Neon을 1:1로 교대합니다. 한쪽만 가능하면 그 모델이 순번 하나를 쓰고, 둘 다 불가하면 순번을 쓰지 않고 Sonnet으로 넘어갑니다. 재개·검증만 하는 호출도 순번을 쓰지 않습니다. 로그의 `turn k/n`은 사용 가능한 슬롯 중 이번 위치입니다 |
| 네 역할의 thinking | Sol high..max, Neon high..xhigh, Sonnet max. 단, planner는 세 모델 모두 소유자 고정 xhigh |
| frontend·designer | hard·other 모두 Sonnet → Neon(한도 대체), thinking Sonnet max, Neon high..xhigh |
| explore·librarian·qa | hard: Terra → DeepSeek / other: DeepSeek → Terra, `effort`는 `fixed` max |
| security-reviewer | 그대로입니다(Fable → Opus, `fixed` xhigh) |
| reviewer·verifier 후보 | 표의 `reviewer`·`verifier`는 `hard`·`other` 모두 `claude-opus-5-6`, `gpt-6.3-astra`, `gemini-4-neon` 3사 고정이고, thinking은 Opus high, Astra xhigh, Neon xhigh(`byModel`, 역할 기본 `range` high..xhigh)입니다. agy Neon(위 2026-12-22 절) 말고는 agy 모델·Fable·DeepSeek·Sonnet·Sol·Terra는 리뷰어도 검증자도 되지 않습니다 |
| reviewer 순번(`rotation`) | 표의 `reviewer.rotation`은 `{ claude-opus-5-6: 1, gpt-6.3-astra: 1, gemini-4-neon: 1 }`이며, 같은 가중치는 키 순서로 정렬되어 3칸 주기 `[opus, astra, neon]`가 됩니다(Astra는 Codex 한도가 가장 빨리 닳으니 지켜봄). 구현과 다른 회사이면서 사용 가능한 독립 후보만 남긴 슬롯 목록에서 `turn % 길이` 칸을 고릅니다(구현 Sonnet·Opus → Astra, Neon 차례, 구현 Neon → Opus, Astra, 구현 Sol → Opus, Neon, 구현 모름 → 3칸 주기 그대로). 교대에서 뺀(예비로 바꾼) 목록 속 모델은 교대 후보 뒤에 이어지며, 독립 후보가 같은 회사 후보보다 먼저이고 교대에서 이미 확인한 후보는 다시 확인하지 않습니다. 교대 차례는 상위 모델(Opus·Astra·Neon·Fable)만 받습니다. 순번 상태는 `globalThis[Symbol.for("xiegent.reviewerTurn.v1")]`이며 새 리뷰어 자식을 띄울 때만 전진합니다(`resume`·`dry`·`verifier`·같은 호출 내 재시도는 전진하지 않음). route 로그에 `turn <n>/<길이>`가 남고, `rotation`이 없는 사용자 표는 기존 `REVIEWER_INDEPENDENT` 순서를 씁니다 |
| 리뷰어 한도·없음 | 독립 후보가 모두 쉬면 같은 회사의 상위 모델(`low independence`, 단 구현 모델 본인은 제외)로 내려가고, 그래도 없으면 `No usable reviewer`(NO_REVIEWER) 오류입니다. DeepSeek도 설정의 Sonnet도 대신하지 않습니다 |
| verifier | 구현 모델과 리뷰어 모델을 후보에서 뺍니다(`canonicalModel` 기준, 모든 경로·계정 포함). Opus·Astra·Neon 3사가 후보이므로 서로 다른 회사의 구현+리뷰어 뒤에는 제3의 독립 회사를 우선으로 고릅니다(배포 표의 `openai-codex/gpt-6.3-astra`로 Astra를 해석하며, 공식 Codex 구독 로그인이 없으면 건너뜀). 남은 후보가 없으면 `noCandidate`를 달아 NO_REVIEWER로 거절합니다 |
| effort `range` | reviewer·verifier의 역할 기본 `effort`는 `{ "rule": "range", "min": "high", "max": "xhigh" }`이고 모델별 `byModel`이 그 위에 덮습니다. 범위는 Jev 수준을 `[min, max]`로 자르고(예: `[high, xhigh]`에서 `low`·`medium` → `high`, `max` → `xhigh`), Jev가 꺼졌거나 실패하면 `max` 쪽 값을 씁니다. 명시 `thinking` 인자가 있으면 그 값이 이기고, 모델별 상한(`capThinking`)은 그대로 적용됩니다. 다른 역할도 같은 `range` 규칙을 쓸 수 있습니다 |
| 시험 | 2026-12-11 개편 전 표는 `tests/fixtures/role-model-table.before-2026-12-11.json`(12-09 결정 전 표는 `before-opus-fable.json`)에 고정했습니다. 새 순번·범위·표 계약은 `tests/role-routing{,-task}.test.mjs`, `tests/reviewer-rotation.test.mjs`, `tests/reviewer-opus-fable*.test.mjs`, `tests/role-model-table.test.mjs`가 고정합니다 |

## Claude 5.6 전환 (Opus·Sonnet 5.6 출시)

배포 표와 `config/xiegent-task.json`의 네이티브 Anthropic 후보는 `claude-opus-5-6`·`claude-sonnet-5-6`(`anthropic/…`)입니다. 역할 순서·비율·thinking·대체·리뷰어 회사 규칙은 그대로이고 모델 id만 바뀌었습니다. Opus 5.6도 Opus 5.5처럼 max를 쓰지 않습니다(`NO_MAX_MODELS`). `claude-opus-5-5`·`claude-sonnet-5-5` 항목은 옛 표와 PR의 `구현 모델:` 줄을 읽기 위해 남기고 어느 역할도 기본으로 쓰지 않습니다. agy 경로(`agy-claude-*-5-5`)는 여전히 5.5이고 `canonicalModel`도 5.5이므로 Opus 5.6과 같은 모델로 보지 않습니다(같은 모델 제외는 같은 버전끼리만, 계정을 넘어 적용). 아래 절의 `claude-opus-5-5` 등은 그 시점 기록입니다.

## 2026-12-06 균형형 배치가 바꾼 것 (기록, 2026-12-11 결정으로 대체됨)

설계: `docs/specs/2026-12-06-balanced-model-mapping-agy-write-design.md`(사용자 승인). 아래 표는 2026-12-06 시점의 기록이며, 지금 동작은 위 "2026-12-11 소유자 결정" 절이 정합니다.

| 항목 | 지금 |
|---|---|
| backend·debugger·planner | 당시에는 난이도별로 첫 후보를 다르게 정했습니다. 이 방식은 2026-12-11 소유자 결정으로 폐지되었고, 지금은 devops와 같이 Sol ↔ Neon 교대, 대체 Sonnet입니다 |
| frontend·designer | Max Sonnet → agy Sonnet(R2 전에는 건너뜀) |
| 리뷰 회사 짝 | Anthropic 구현 → Astra → Neon / OpenAI 구현 → Neon → Max Opus → agy Opus / Google 구현 → Astra → Max Opus → agy Opus. 다음 라운드도 실제 구현 모델의 회사로 다시 고릅니다. 구현과 같은 모델은 Max·agy 두 경로 모두 빠집니다(`canonicalModel`) |
| agy 리뷰어 | 빈 폴더가 아니라 리뷰할 저장소를 cwd로 읽기 전용 deny 설정으로 띄웁니다. 자동 리뷰의 `agy-no-repo-access` 제외는 없어졌습니다 |
| agy 한도 확인 | 모든 agy 후보는 실행 직전 `agy -p /usage --output-format json`을 빈 폴더·읽기 deny로 조회합니다. 그 모델 그룹의 5시간·주간 중 하나라도 25% 미만이면 `agy-usage-low`, 조회 실패면 `agy-usage-unavailable`로 건너뛰고 다음 후보로 갑니다(`extensions/xiegent-task/agy-usage.ts`) |
| 모델 표 | `agy-claude-opus-5-5`·`agy-claude-sonnet-5-5` 항목 추가, 각 항목에 `canonicalModel`·`pi.effortByUse`. Neon은 `pi.canEdit: true`인 네이티브 pi 자식이므로 agy 쓰기 통과 목록과 격리 클론을 쓰지 않습니다 |
| 개인 `writing` category | 파일을 쓰는 category의 agy 대체 모델도 R2 전에는 `agy-write-not-enabled`로 건너뜁니다 |

## 2026-12-09 소유자 결정: 리뷰는 Opus 또는 Fable (기록, 2026-12-11 결정으로 대체됨)

소유자 지시("리뷰는 opus 혹은 fable"). 근거와 단위 B의 변경은 `plans/2026-12-09-adversarial-fixes.md`입니다. 아래 표는 2026-12-09 시점의 기록이며, 2026-12-11 결정으로 리뷰어·검증자는 다시 Opus·Astra·Neon 3사로 바뀌었습니다(위 "2026-12-11 소유자 결정" 절 참조).

| 항목 | 지금 |
|---|---|
| reviewer·verifier 후보 | 표의 `reviewer`·`verifier`는 `hard`·`other` 모두 `claude-opus-5-5`, `claude-fable-5-2`뿐입니다. Google 모델(Neon)·agy 모델(agy Opus)·OpenAI 모델·DeepSeek은 리뷰어도 검증자도 되지 않습니다. `role-routing.ts`의 순서 규칙(`REVIEWER_INDEPENDENT` 등)은 이 목록에 든 id만 후보로 씁니다 |
| 리뷰어 | Sonnet 구현 → Opus, Opus가 한도면 Fable. Opus 구현 → Fable. Astra·Neon 구현 → Opus, Opus가 한도면 Fable(`REVIEWER_INDEPENDENT`의 `openai`·`google`에 Opus 바로 뒤로 Fable을 넣음) |
| 둘 다 못 쓸 때 | `No usable reviewer`(NO_REVIEWER) 오류입니다. DeepSeek도 설정의 Sonnet도 대신하지 않습니다 |
| verifier | 구현 모델과 리뷰어 모델을 후보에서 뺍니다(같은 모델의 다른 계정·agy 경로 포함, `canonicalModel` 기준). Sonnet 구현 + Opus 리뷰어 → Fable, Sonnet 구현 + Fable 리뷰어 → Opus. Opus 구현 + Fable 리뷰어 → 후보 없음 |
| verifier 후보 없음 | `pickReviewModel`이 `noCandidate`를 달아 실패하고 `routeReview`가 `null`을 돌려줍니다. 리드가 `reviewer_model`로 부르면 `No usable reviewer`로 거절하고, 자동 재확인은 기록되는 경로(리뷰어의 새 읽기 전용 세션, `low independence`)로 가며, `resume`은 같은 거절을 크래시 없이 냅니다. 이전에는 표 실패가 조용한 대체였습니다(`agents.reviewer` 매핑의 Opus·Sonnet). 그 밖의 verifier 실패(표에 없는 구현 모델 등)는 지금처럼 매핑으로 돌아갑니다 |
| 독립성 낮음 | Opus·Fable은 둘 다 Anthropic이라 Anthropic 구현의 리뷰어는 같은 회사로 `low independence`이 로그에 남습니다. 이 지시의 결과입니다 |
| 줄어드는 것 | #93의 다른 회사 리뷰어 둘 동시 판정에서 두 번째 리뷰어를 `low independence`으로 고르지 않게 되어 리뷰가 1회로 줄 수 있습니다 |
| 시험 | 결정 전 표를 `tests/fixtures/role-model-table.before-opus-fable.json`에 고정했습니다. 회사 짝 동작 자체가 주제인 시험은 그 표를 읽고, 저장소 표는 `tests/reviewer-opus-fable*.test.mjs`와 `tests/role-model-table.test.mjs`가 새 값으로 시험합니다 |

## 들어 있는 것

| 칸 | 사양서 | 내용 |
|---|---|---|
| `roles` | 1-1, 1-2 | 역할 12개(planner, backend, debugger, reviewer, verifier, security-reviewer, frontend, designer, explore, librarian, devops, qa). 역할마다 `cli`, 어려운 일 순서 `hard`, 그 밖의 일 순서 `other`, `effort` 규칙 |
| `taskTypes` | 1-3 | 작업 유형 10개와 유형별 첫 후보 `first`, 피할 것 `avoid`(사양서 문구 그대로). 근거(강점) 칸은 사양서 1-3절에 두고 옮기지 않았습니다 |
| `handoff` | 1-3 | 다음 순서로 넘기는 때, 같은 회사 안의 계정 순서, 커밋 뒤 회사 고정, PR 본문의 `구현 모델:` 줄 |
| `models` | 1-1, 1-2, 4 | 모델 항목 15개(현재 기본 모델 id 9개 + 이전 5.5 모델 2개 + agy 경로 3개 + native Hydrogen 1개). 모델마다 회사, 워커 CLI, pi가 부르는 이름과 pi 자식이 파일을 고칠 수 있는지(`pi.canEdit`) |

모델 id는 실제 id입니다: `claude-opus-5-6`, `claude-sonnet-5-6`, `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-fable-5-2`, `gemini-4-neon`, `gemini-4-hydrogen`, `gemini-4-hydrogen-native`, `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `deepseek-v4.1-flash-fast`, `agy-claude-opus-5-5`, `agy-claude-sonnet-5-5`, `agy-gemini-4-neon`. `tests/role-model-table.test.mjs`가 이 목록과 대조하므로 오타는 시험에서 걸립니다. Anthropic과 DeepSeek의 pi 이름은 `config/xiegent-task.json`이 이미 쓰는 id와도 대조합니다.

## 형식과 이유

- **JSON입니다.** 읽는 쪽이 `JSON.parse` 하나로 읽습니다. orca-xiegent의 `pick`은 xiegent-pi의 고정 커밋에서 이 파일을 `git show <커밋>:config/role-model-table.json`으로 가져올 수 있고, 파서나 TypeScript 실행이 필요 없습니다. `config/xiegent-task.json`과 같은 형식이라 pi의 다른 설정 파일과 어긋나지 않습니다. 사람이 읽을 설명은 파일 맨 위 `_comment`와 이 문서에 있습니다.
- **이름이 `role-models.json`이 아닌 이유.** xiegent-agy에 이미 `config/role-models.json`(역할→등급 pro/flash)이 있습니다. 내용이 다른 같은 이름을 두면 두 저장소를 대조할 때와 이식할 때 헷갈립니다.
- **`version`** 은 형식이 바뀔 때만 올립니다(지금 1). `pick`은 모르는 버전을 거부해야 합니다.
- **순서 있는 역할과 회사 짝 역할.** `selection`이 없으면 `hard`/`other`는 기본 순서입니다. 유효한 `rotation`이 있으면 사용 가능한 슬롯 중 이번 모델(Neon이면 agy Neon도 바로 뒤에 함께)만 맨 앞으로 옮기고 나머지는 표 순서를 따릅니다. 429 인계 목록도 같은 순서입니다. `reviewer`와 `verifier`는 `selection: "company-pair"`: 목록은 후보 모음이고 순서가 아닙니다. 구현 모델의 회사를 보고 사양서 2절이 정합니다. 2절의 회사 짝은 아래 "실행 중 한도(429)와 회사 짝"에서 `role-routing.ts`가 읽습니다.
- **`effort`.** `{ "rule": "fixed", "value": "xhigh" }`는 고정(planner·security-reviewer), `{ "rule": "range", "min": "high", "max": "xhigh" }`는 Jev 값을 `[min, max]` 범위로 자름(reviewer·verifier), `{ "rule": "jev" }`는 Jev가 작업마다 정합니다. `byModel`은 고른 모델의 thinking을 따로 정합니다(위 "2026-12-11 소유자 결정"). max는 Sol·Sonnet·Terra·DeepSeek·Neon 같은 낮은 모델에만 쓰고 Opus·Astra에는 쓰지 않습니다(2026-12-11 소유자 결정).
- **`pi.ref`와 `pi.canEdit`.** pi가 직접 부르는 이름입니다. Neon은 접미사 없이 `google-ai-ultra/gemini-4-neon`으로 부릅니다. `gemini-4-hydrogen`은 읽기 전용(`canEdit: false`)인 agy 모델이며, 쓰기 가능한 네이티브 경로는 별도 모델 `gemini-4-hydrogen-native`(`google-ai-ultra/gemini-4-hydrogen`, `canEdit: true`, `canonicalModel: "gemini-4-hydrogen"`)로 둡니다. OpenAI 모델(`gpt-6.3-astra`·`gpt-6.2-sol`·`gpt-6.1-terra`)은 공식 ChatGPT 구독 경로 `openai-codex/*`(`canEdit: true`)를 둡니다. `multimodal`에서는 `agy/gemini-4-hydrogen-medium`으로 부르며, 표의 agy `ref`는 effort 앞부분까지입니다.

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
- **순서와 건너뛰기.** 그 역할의 순서를 앞에서부터 보고 첫 사용 가능 모델을 씁니다. 건너뛰는 것: (a) 표에 없는 모델 id, (b) `pi.canEdit: false`인 agy 모델(쓰기 권한이 없음; 배포 범주 중 `multimodal`만 agy로 시작하고 `cross-review`는 대체로 agy Neon을 씀), (c) pi 카탈로그에 없는 모델(`unknown-model`), 로그인·키가 없는 공급자(`no-login`), 또는 구독 OAuth 없이 API 키만 있는 `openai` 후보와 계정 훅이 구독 전용으로 정한 provider의 후보(`no-subscription`). 후보가 없거나 순서가 비면 매핑으로 돌아갑니다.
- **로그인 확인과 카탈로그 전제.** pi 확장 API의 `ctx.modelRegistry`를 씁니다(네트워크 호출 없음). 계정 훅(`extensions/xiegent-task/account-hooks.ts`, 선택)이 등록돼 있으면 spawn 직전과 같은 규칙으로 후보를 리드의 계정으로 옮긴 뒤 `find(provider, id)`(메모리의 카탈로그)와 `hasConfiguredAuth(model)`(저장된 로그인·키·환경변수)을 확인하고, 같은 회사의 다른 계정 중 하나가 구독(OAuth)으로 로그인돼 있으면 기본 계정에 로그인이 없어도 후보로 씁니다(`XIEGENT_TASK_FOLLOW_SUBS=off`면 기본 계정만 봅니다). 훅이 없으면 표의 pi 이름 그대로 확인합니다. `openai` 후보(와 훅이 구독 전용으로 정한 provider)는 `isUsingOAuth(model)`이 참(`/login openai` 등 ChatGPT 구독)일 때만 쓰고, 환경변수 `OPENAI_API_KEY`나 저장된 API 키만 있거나 `isUsingOAuth`가 없는 구버전·stub이면 `no-subscription`으로 건너뜁니다(Anthropic 등 다른 공급자의 인증 판단은 그대로). 패키지 표(`config/role-model-table.json`)는 OpenAI 모델(`gpt-6.3-astra`·`gpt-6.2-sol`·`gpt-6.1-terra`)에 공식 ChatGPT 구독 경로 `openai-codex/*`(`canEdit: true`, `/login openai-codex`)를 둡니다. 다른 공급자나 커스텀 경로를 쓰려면 `~/.pi/agent/role-model-table.json`(같은 형식)에 해당 모델의 pi 이름 차이만 적으면 됩니다(아래 "사용자 표·설정 합치기"). pi 1.10.0 번들 카탈로그에는 `gpt-6.3-astra`(`openai`·`openai-codex`)가 들어 있으며, 구버전(예: pi 1.5.0에는 `gpt-6.2-astra`·`gpt-6.2-sol`이 없음)처럼 내장 카탈로그에 해당 id가 없으면 원격 카탈로그 갱신(`pi update --models`)이나 `models.json`으로 카탈로그가 그 id를 알고 있어야 합니다. 모르면 로그인했더라도 `unknown-model`로 건너뛰어 Neon·Sonnet 등으로 남습니다. `find`나 `hasConfiguredAuth`가 없는 pi(구버전, 시험 stub)면 라우팅하지 않습니다.
- **effort.** `fixed`는 그 값(planner·security-reviewer xhigh)으로 고정되어 난이도 라우팅(Jev)이 덮어쓰지 않습니다. `range`는 reviewer·verifier의 `high..xhigh`처럼 Jev 수준을 `[min, max]`로 자르고(고른 모델의 `byModel` 항목이 있으면 그 값·범위가 먼저) Jev가 꺼졌거나 실패하면 `max`(xhigh)를 씁니다. `jev`는 표가 정하지 않으므로 난이도 라우팅이 정합니다. 역할의 설정 값 `agents.<role>.thinking`은 상한이라 Jev는 그보다 낮출 수만 있고, 설정이 `low` 이하이면 Jev를 부르지 않습니다. 표에 범위가 없는 Opus 5.5·5.6은 Jev가 어렵다고 한 작업을 `high`로 합니다(위험한 작업은 상한까지): 2026-12-23에 과제 5개를 두 번씩 돌려 보니 `xhigh`는 결함이 줄지 않고 모델 시간만 35% 길었습니다(`medium`은 더 빨랐지만 막는 결함 1건). 사용자 설정이 reviewer·planner·security-reviewer의 모델을 직접 정해도 세 역할의 수준은 Jev가 바꾸지 않습니다. 명시 `thinking` 인자와 상한(`capThinking`)은 그대로 적용됩니다.
- **대체(fallback).** 표로 고른 자식은 재시도 가능한 일반 오류(종료 1 등)에도 표의 다음 후보를 먼저 씁니다. 커밋 전에 표 후보가 소진됐을 때만 설정의 `agents.<role>.fallback`을 씁니다.
- **reviewer·verifier**는 `selection: "company-pair"`라 순서로 고르지 않습니다. `task`에 `impl_model`(구현 모델)을 주면 아래 "회사 짝"과 `rotation` 순번으로 고르고, `reviewer`에 `impl_model`이 없으면 같은 폴더에서 마지막으로 완료된 구현 자식(`backend`·`frontend`·`devops`·`planner`)의 모델을, 없으면 리드의 모델을 구현 모델로 보고 다른 회사에서 고릅니다(2026-12-23). 로그에는 `impl_model not given: assumed <모델>`을 남깁니다. 다른 회사 후보가 없으면 이 추정을 쓰지 않고, 표에 `rotation`이 있으면 표 목록 안에서 순번으로 고릅니다.
- **overlay.** 사용자의 `~/.pi/agent/xiegent-task.json`이 그 역할의 model·thinking·fallback·panel·route를 배포 파일(`config/xiegent-task.json`)과 다르게 정했으면 사용자 설정이 이깁니다. 사용자 파일에 그 역할이 없거나 배포 파일과 같게 적혀 있으면 사용자 지정이 아닙니다(아래 "사용자 표·설정 합치기").
- **사용자 표·설정 합치기 (2026-12-09).** 설치본 `~/.pi/agent/role-model-table.json`과 `xiegent-task.json`은 배포 파일의 통째 복사본이 아니라 배포 파일 위에 얹는 차이입니다(`extensions/shared/config-overlay.ts`). 둘 다 같은 규칙입니다.
  - 합치기: 객체는 키별로 재귀로 합치고, 스칼라·`null`은 사용자 값이 이기며, 배열은 이어 붙이지 않고 사용자 배열로 바꿉니다. 사용자 파일이 정한 키는 그대로 이기고 적지 않은 키는 배포 값을 따라갑니다(예: 표의 reviewer `effort`는 `range high..xhigh`). `__proto__`·`constructor` 같은 키는 값으로만 읽고 프로토타입을 건드리지 않습니다.
  - 표(`loadMergedRoleModelTable`, `role-routing.ts`): 사용자 표가 없거나 읽을 수 없거나 JSON이 깨졌으면 배포 표만 씁니다(경고 없음, 예전과 같음). 합친 결과가 모양 규칙(`version` 1, `models`·`roles` 객체)을 어겨도(배열, 버전 불일치 등) 배포 표만 씁니다. 배포 표를 읽을 수 없을 때는 온전한 사용자 표는 그대로 쓰고, 부분 표는 배포 표의 경고를 돌려줍니다.
  - 설정(`index.ts`의 `loadConfig`): 사용자 파일이 있을 때만 배포 `config/xiegent-task.json` 위에 합칩니다. 없으면 예전처럼 기본값만이고, 깨졌으면 예전처럼 오류와 기본값입니다. `agents.<역할>` 항목만 합치지 않고 사용자 항목이 그 역할을 통째로 바꿉니다. 그래서 `overlayDecidesRole`(고치지 않음)은 합친 `agents`를 받아도 답이 같고, 호출부도 그대로입니다. 사용자 파일에 `providerPackages`만 있으면 모든 역할이 배포 매핑을 쓰고 표 라우팅이 됩니다. 배포 파일이 없으면(`extensions/`만 복사한 경우) 사용자 파일만 읽고, 있는데 읽을 수 없으면 경고 한 줄과 함께 사용자 파일만 읽습니다.
  - 경고: 사용자 파일이 배포 값을 덮은 경로(배포에 있던 값과 다른 값, 12개까지)를 `xiegent-task.json overrides shipped values: agents.backend, maxConcurrent` 같은 한 줄로 세션 시작 때 알립니다. 같은 줄은 PC마다 한 번만 알리고, 덮은 경로가 바뀌면 다시 알립니다(`~/.pi/agent/xiegent-task-overrides.seen`). 더한 키와 같은 값, `_comment`는 넣지 않습니다.
  - 로그인 누락 알림(`login-notice.ts`)도 같은 합친 `agents`에서 공급자를 읽습니다.
- **표 파일이 없거나 깨진 경우**(JSON 오류, 버전 불일치) 매핑으로 띄우고 경고를 세션당 한 번 남깁니다. 역할이 표에 없거나 항목 모양이 틀린 역할만 매핑으로 돌아가고 나머지는 라우팅합니다.
- **로그 한 줄** (`XIEGENT_ROUTE_LOG=0`이면 끔): `role-model backend (other): google-ai-ultra/gemini-4-neon thinking high..xhigh; turn 2/2`.

## 실행 중 한도(429)와 회사 짝 (`role-routing.ts` `nextOnLimit`·`pickReviewModel`, `retry.ts`)

모드 A·B에서 표로 모델을 고른 역할 자식에만 적용합니다(모드 C·D와 표가 라우팅하지 못한 역할은 `limitRoute`가 없어 옛 동작 그대로입니다). 모델을 부르지 않는 결정 규칙이고, 시험은 가짜 자식·가짜 레지스트리로 합니다.

**한도 때 다음 후보 (사양서 1-3절, `handoff`)**
- 한도로 보는 것은 `retry.ts`의 `limitKind`가 읽는 오류입니다(429, rate limit, `rate_limit_exceeded`, quota, `usage_limit_reached`/`usageLimitReached`, `RESOURCE_EXHAUSTED`, too many requests 등, 대소문자 무관). 키 거부·접근 거부도 같은 길을 탑니다. `agy` 자식의 한도 실패도 `runAgyChild`가 `limitKind`로 판정해 `rests`에 등록하고 `nextOnLimit`을 탑니다.
- 자식이 한도로 끝나면 그 역할 순서에서 **현재 모델 다음의 사용 가능한 후보**로 다시 띄웁니다. 이미 한도로 쉬는 모델(`rests`)은 같은 세션의 다음 작업(`routeRole`·`routeReview`·`runWithRetry`)에서도 건너뛰고, 이미 쓴 모델로 되돌아가지 않아 무한 반복이 없습니다. 넘긴 이유는 상태 항목과 경로 로그 한 줄로 남깁니다.
- **커밋 전 표 소진 시 설정 `fallback`:** 커밋 전에 역할 표에 남은 후보가 없으면 `config/xiegent-task.json`의 설정 `fallback` 체인으로 넘기고 넘긴 이유(회사가 바뀌면 그 사실)를 한 줄 남깁니다. 단, 표로 고른 리뷰어·검증자는 해당 후보만 쓰고 설정 대체는 쓰지 않습니다. 설정 `fallback`도 없거나 모두 한도이면 멈춥니다.
- **커밋이 생긴 뒤에는 회사를 바꾸지 않습니다.** 자식 작업 폴더의 git HEAD를 비동기로 시도 전후에 조회(`gitHeadOf`)하고, HEAD가 달라지면 `git rev-list <전>..<후>`(`gitHasNewCommits`)로 실제 새 커밋이 생겼는지 판정합니다(브랜치만 조상 커밋으로 바꾼 경우는 커밋으로 치지 않음). 시도 뒤 HEAD·rev-list 조회가 실패하면 한 번 더 보고, 그래도 실패하면 커밋으로 단정하지 않고 `unable to verify commit status`로 멈추고 알립니다. 한도와 커밋이 같은 시도에서 일어나도 커밋으로 치며 한 번 커밋이 있으면 이후 시도에서도 유지합니다. 이때 **역할 표 안의 같은 회사 다음 후보가 있으면 그것**으로 넘기고(설정 `fallback`은 커밋 뒤에는 쓰지 않음), **없으면 멈추고** 오류 끝에 "사람이 정하라"는 줄을 붙입니다. 같은 회사의 다른 *계정*으로 바꾸기는 계정 훅(`account-hooks.ts`, 선택)이 하며, 넘길 후보·fallback에도 같은 훅을 적용합니다.
- **계정 번갈아 쓰기 (선택, 계정 훅).** 계정 훅이 등록돼 있으면 표가 고른 모델과 `limitRoute` 후보를 같은 회사의 구독 계정들로 펼칠 수 있습니다(`spreadChain`). 한도가 걸리면 같은 모델의 다음 계정이 먼저이고, 같은 회사라서 커밋 뒤에도 넘어갑니다. 후보의 계정 하나가 쉬어도 다른 계정이 쉬지 않으면 그 후보는 `limit-rest`로 건너뛰지 않습니다. 훅이 없으면 계정 하나로 동작합니다. 세션 파일을 이어 쓸 때는 마지막 계정에서 시작하고, 계정을 바꿔도 같은 파일을 이어 쓰며 끝낸 계정을 기억합니다.
- 자식의 공급자 로그인이 풀리면 리드 화면에 `/login <provider>`를 안내하며, 같은 공급자의 작업 시도가 성공할 때까지 한 번만 표시하고 기존 대체·재시도는 그대로 진행합니다.
- **관리형 자식의 프롬프트 전송 전 중단.** 해당 실행의 IPC로 `identity_unknown`을 확인하면 그 계정의 해당 모델을 접근 거부처럼 30분간 쉬게 하고 같은 작업에서는 다시 쓰지 않습니다. 같은 모델의 다음 계정부터 표 순서로 넘기고, 남은 후보가 없으면 `/login <provider>`로 다시 로그인하라고 안내합니다. 준비 신호만 늦은 경우(`ready_timeout`)에는 쉬게 하지 않고 같은 회사·같은 모델의 다른 계정으로 넘깁니다. 한 작업에서 각 계정은 한 번만 시도하고, 남은 계정이 없으면 멈춥니다. 두 경우 모두 재시도 횟수와 대기 시간을 쓰지 않고 전환을 경로 로그와 시도 기록에 남깁니다. 다른 관리형 중단이나 프롬프트 전송 뒤의 중단은 요청을 중복 전송하지 않도록 즉시 멈춥니다.
- 커밋을 알 수 없는 비-git 폴더는 커밋 없음으로 봅니다. 같은 폴더에서 리드가 새 커밋을 만들어도 `rev-list`가 비지 않으므로 그 경우는 커밋으로 쳐서 회사를 바꾸지 않는 쪽(안전한 쪽)으로 틀립니다.
- 위 관리형 중단과 별개로, 한도가 아닌 일반 오류는 모델을 쉬게 하지 않습니다. 시간 초과나 수정 뒤 오류면 멈춥니다. 수정 전에는 같은 모델의 다른 계정이 먼저이며 재시도 횟수를 쓰지 않습니다. 그 뒤에는 남은 재시도 횟수 안에서 표 순서와 커밋 뒤 회사 제한을 따릅니다. 설정 대체나 `low independence` 후보로 넘기면 그 사실을 기록합니다. agy의 일반 오류(`agy-usage-low`, agy 없음 등)도 표의 다음 후보, 그다음 설정 대체 순서와 커밋 뒤 회사 제한을 따르며, 재시도 횟수와 대기 시간은 쓰지 않습니다.

**회사 짝 (사양서 2-1절, Requirement 2-A)**
- `task`의 선택 인자 `impl_model`(PR 본문 "구현 모델:" 줄의 모델, 표 id나 pi 이름, agy는 effort 접미사 허용)을 `subagent_type: reviewer`와 함께 주면 리뷰어를 구현 회사와 다른 회사에서 고릅니다. `reviewer_model`도 함께 주면 같은 자식이 검증자가 되어 구현·리뷰어와 또 다른 세 번째 회사에서 고릅니다. 자동 리뷰 루프의 리뷰어는 구현 자식의 모델을 `impl_model`로 넘깁니다.
- 짝: Google 구현 → 리뷰어 Opus, 검증자 OpenAI(어려운 일 Astra, 그 밖 Sol). OpenAI 구현 → Opus, Neon. Anthropic 구현 → Astra, Neon. Claude가 한도라 쉬는 중이면 리뷰어와 검증자 회사를 맞바꿔 세 회사가 서로 다름을 지킵니다. 후보 모델은 표의 `reviewer`·`verifier` 목록에서 회사로 거릅니다. 짝 표 자체는 `role-routing.ts`의 `REVIEW_PAIRS`에 사양서 2-1절 그대로 있습니다. 2026-12-09에는 후보 목록이 Opus·Fable뿐이었으나, 2026-12-11 이후에는 Opus·Astra·Neon 3사로 돌아왔고 `reviewer`는 구현과 다른 회사 후보 중 `rotation`(Opus → Astra → Neon 같은 비율) 순번으로, `verifier`는 구현·리뷰어와 다른 제3의 회사를 우선으로 고릅니다(위 "2026-12-11 소유자 결정"). 검증자는 구현 모델과 리뷰어 모델을 후보에서 뺍니다.
- `cross-review` 범주는 역할 표의 `reviewer`와 별개입니다. 네이티브 Neon이 저장소에서 diff와 파일을 직접 읽고, 실패하면 agy Neon, 그다음 설정의 DeepSeek 대체 모델로 넘어갑니다(2026-12-22).
- **독립성 낮음.** 구현 모델이 표에 없거나, 독립 회사 후보가 로그인이 없거나 한도로 쉬거나, 리뷰어 회사가 구현과 같거나 알 수 없으면 이미 쓴 회사로 내려가고 로그에 `low independence: <이유>`를 남깁니다. 리뷰어는 구현 모델을 몰라도(위의 추정까지 못 쓸 때) 표 목록 안에서 순번으로 고르고, 고를 모델이 하나도 없으면 `NO_REVIEWER` 오류로 멈춥니다. 검증자는 구현 모델을 모르면 지금 매핑(`config/xiegent-task.json`)으로 돌아가고, 구현·리뷰어 모델을 빼고 남는 후보가 없으면 `NO_REVIEWER`로 거절됩니다.
- 리뷰어·검증자 자식이 한도를 만나면(`agy` 포함) 독립 회사 후보를 먼저, `low independence` 후보를 마지막에 넘기며(`low`로 표시, 넘길 때 `low independence`을 로그에 남김), `reviewer` 세션을 `resume`할 때는 처음 고른 회사 짝 모델을 유지하고 권한 상실 등으로 모델이 바뀌면 `low independence`을 남깁니다.
- 소유자가 `~/.pi/agent/xiegent-task.json`에 reviewer를 정했으면 그것이 이깁니다(overlay).


## 사양서와 팀 규칙이 다른 곳

사양서를 따랐습니다.

- (2026-12-05 성능 우선 사양서 Requirement 1이 아래 12-04 순서를 바꿨습니다. 아래는 그 전 기록입니다.)
- **debugger 어려운 일.** 사양서 1-2절은 Neon → Astra → Opus("12-04 근거로 고침")이고 팀 규칙 0절도 같습니다. 사양서 9절 "소유자가 정할 것"의 제안(debugger 어려운 일 Opus)은 1-2절이 고치기 전의 제안이라 따르지 않았습니다.
- 나머지 역할(planner, backend, frontend·designer, security-reviewer, explore 등)은 사양서 1절과 팀 규칙 0절이 같았습니다.
- 팀 규칙 4절의 옛 문장(구현은 Claude와 agy에 나눔)은 0절이 앞서므로 반영하지 않았습니다.

## 지금 `config/xiegent-task.json`과의 차이

모드 A·B에서는 `config/role-model-table.json`이 우선이고, `config/xiegent-task.json`은 모드 C·D와 표가 라우팅하지 못한 역할의 기본 매핑입니다.

| 역할 | 표(`config/role-model-table.json`, 2026-12-11) | 기본 매핑(`config/xiegent-task.json`) |
|---|---|---|
| planner | Sol ↔ Neon 교대, 대체 Sonnet, xhigh 고정 | Opus 5.6 xhigh, 대체 Sonnet 5.6 |
| backend | Sol ↔ Neon 교대, 대체 Sonnet, thinking Sol high..max, Neon high..xhigh, Sonnet max | Opus 5.6 xhigh, 대체 Sonnet 5.6 |
| debugger | Sol ↔ Neon 교대, 대체 Sonnet, thinking은 backend와 같음 | Opus 5.6 xhigh, 대체 Sonnet 5.6 |
| reviewer | Opus·Astra·Neon 3사, 구현과 다른 회사 후보 중 `rotation` Opus → Astra → Neon 같은 비율 순번, thinking Opus high, Astra·Neon xhigh | Opus 5.6 xhigh, 대체 Sonnet 5.6 |
| verifier | Opus·Astra·Neon 중 구현·리뷰어 모델 제외(제3의 회사 우선), 없으면 거절, thinking은 reviewer와 같음 | 없음(표로만 고름) |
| security-reviewer | Fable 5.2, 대체 Opus, xhigh 고정 | 같음 |
| frontend, designer | Sonnet → Neon, thinking Sonnet max, Neon high..xhigh | Sonnet 5.6 xhigh 고정 |
| explore, librarian, qa | hard: Terra → DeepSeek / other: DeepSeek → Terra, max 고정 | DeepSeek, thinking이 역할마다 고정 |
| devops | Sol ↔ Neon 교대, 대체 Sonnet, thinking은 backend와 같음 | DeepSeek xhigh, 대체 Sonnet 5.6 |

## OpenAI(Codex 구독) 확인 (사양서 4절, 8절 "미확인"의 답)

pi가 ChatGPT(Codex) 구독 계정으로 `gpt-6.2-sol`·`gpt-6.2-astra`를 부를 수 있는지 pi 공식 문서(`@earendil-works/pi-coding-agent`·`@earendil-works/pi-ai` 1.5.0 npm 패키지, 저장소 <https://github.com/earendil-works/pi>)로 확인했습니다. 팀 규칙 4-1절에 따라 실제로 부르지는 않았습니다.

**결론: 로그인 경로와 모델 이름은 문서와 코드로 확인했습니다(된다). 구독 계정이 `gpt-6.2-*` 모델을 실제로 받아 주는지는 문서에 없고 부르지 않았으므로 미확인입니다.**

근거(줄 번호는 1.5.0 패키지 파일 기준):

- `pi-ai/README.md:1791` OAuth 공급자 목록: "**OpenAI** (Sign in with ChatGPT: uses the ChatGPT subscription with the OpenAI API)".
- `pi-ai/README.md:1872`: "OpenAI Codex (legacy): Superseded by Sign in with ChatGPT on the OpenAI provider." `pi-coding-agent/CHANGELOG.md:550`: "Use a ChatGPT subscription with the OpenAI provider through `/login openai`."
- `pi-coding-agent/docs/models.md:3`: 내장 공급자는 `/login`으로 시작하고, 모델 설정 파일은 pi에 없는 공급자나 endpoint에만 씁니다. 그래서 `config/models.example.json`에 `openai`를 넣지 않았습니다(넣을 필요가 없고, 기존 시험이 그 파일에 openai가 없다고 단언합니다).
- `pi-ai/dist/providers/openai.js`(공급자 정의): `openai` 공급자에 `oauth`(`name: "OpenAI (ChatGPT subscription)"`, `isSubscription: true`, `loginLabel: "Sign in with ChatGPT"`)와 Responses API가 있습니다. OAuth 로그인일 때 모델 목록에서 빼는 것은 classifier 모델뿐입니다(`filterAllModels`).
- 모델 이름: 1.5.0에 묶인 카탈로그(`pi-ai/dist/providers/data/openai.json`)에는 `gpt-6.1-sol`, `gpt-6-astra`까지 있고 `gpt-6.2-*`가 없습니다. pi는 pi.dev의 새 카탈로그를 덮어씌우며(`docs/models.md:15`, `pi update --models`), live pi의 카탈로그 캐시(2026-12-03, 읽기만 함)에는 `openai/gpt-6.2-sol`, `openai/gpt-6.2-astra`가 `openai-responses` API로 있습니다. pi 1.7.0에서는 로그인한 ChatGPT Codex 구독 계정마다 `gpt-6.2-astra`·`gpt-6.2-sol`이 뜹니다(2026-12-05 `pi-bolt --list-models gpt-6.2`). 패키지 표는 공식 ChatGPT 구독 경로 `openai-codex/<id>`를 기본으로 두고, 다른 공급자나 커스텀 경로가 필요하면 `~/.pi/agent/role-model-table.json`에 `models.<id>.pi` 차이만 적습니다(회사는 `openai`).
- (2026-12-11 전환 메모) Astra는 `gpt-6.3-astra`로 전환되었으며 pi 1.10.0 번들의 `openai`·`openai-codex` 카탈로그에 기본 등록되어 있습니다(`gpt-6.2-sol`은 6.3 미출시로 유지).

미확인과 주의:

- 구독이 모델별로 허용되는지는 문서에 없습니다. 목록에 있어도 ChatGPT 계정에서 실패하는 모델이 있었습니다(`pi-coding-agent/CHANGELOG.md:166`: Codex(legacy) 공급자가 내놓던 `gpt-5.5`는 ChatGPT 계정에서 항상 실패해 뺌).
- 묶인 카탈로그에 `gpt-6.2-*`가 없으므로 새 설치는 카탈로그를 먼저 갱신해야 합니다(`pi update --models`).
- 쓰려면 사용자가 pi에서 `/login openai` → "Sign in with ChatGPT"로 로그인합니다. 옛 Codex 로그인(legacy)은 묶인 카탈로그에 `gpt-6.1-sol`, `gpt-6-astra`까지만 있습니다. 이 PR은 live `~/.pi` 설정을 쓰지 않았습니다.

## `/mapping` — 역할별 모델 확인·수정 / Show and change the model of each role

한국어: pi 터미널에서 `/mapping`(또는 `/mapping backend`)을 입력하면 12개 역할이 실제로 쓰는 정규 모델·비율·예비 모델·적용 범위(기본·이 PC·이번 세션·별도 작업 설정)와 제한(로그인 필요·한도 대기·등록 안 됨·작업에 따라 결정)을 한 화면에서 봅니다. 터미널 밖에서는 편집하지 않고 안내만 합니다. 보기만 해서는 모델 요청·네트워크·작업 생성·순번 소비·파일 저장이 없습니다.

- 키: 목록 `↑↓` 이동, `Enter` 편집, `Esc` 닫기(수정이 남아 있으면 버릴지 묻습니다). 편집 `Space` 추가/제거, `u`/`d` 순서, `1`-`9` 정규 비율(없으면 예비), `r` 정규/예비 전환, `l` 일반·고난도 연결, `Tab` 단계 전환, `Enter` 저장 단계, `Esc` 이전.
- 저장 범위: **이번 세션만**은 현재 세션의 다음 새 작업부터 적용되고 메모리에만 있어 종료·세션 전환·재로딩 시 사라집니다. **이 PC에 계속**은 `~/.pi/agent/role-model-table.json`의 해당 역할만 바꾸고 재시작 후에도 유지됩니다. 둘 다 다음 새 작업부터이며 진행 중인 작업과 기존 대화·모델 기록은 바뀌지 않습니다. 이어 하기는 기존 정책대로 그 시점의 허용 후보를 다시 판정하므로, 저장으로 역할에서 뺀 모델은 이어 하기에서도 다시 허용되지 않습니다(허용 후보에 남은 기록 모델만 유지). 저장 전에 변경 전후와 범위를 보여 주고 한 번 더 확인합니다.
- 원복: **이번 변경 해제**는 세션 변경만 풀고, **기본값 복원**은 그 역할의 `hard`·`other`·`rotation`·`rotationOrder`만 지웁니다(`effort`와 다른 역할은 그대로).
- 개인 파일의 `roles.<역할>.rotationOrder`는 `[모델 id, 비율]` 쌍의 순서 있는 배열로, 그 역할의 교대 전체를 대체합니다(빈 배열은 교대 없이 순차 선택). 이 항목이 없으면 기존 병합(객체는 키별 병합, 배열은 교체)이 그대로입니다. 비율은 1~9의 정수이며 그보다 큰 값은 교대 슬롯을 만들기 전에 교대 없음으로 읽습니다. 모델 id가 숫자 모양이어도 쌍의 순서가 유지됩니다. 사용할 수 있는 배포 표가 없어 개인 표만 읽을 때도 같은 규칙으로 읽습니다.
- 안전: 표에 있는 모델 id만 고르고(역할의 CLI 목록 안에서, 검토자는 상위 모델만) 로그인·한도·작성 권한·검토 독립성·회사 제한·별도 작업 설정 우선은 그대로 적용됩니다. 저장은 다른 창이 파일을 바꿨으면 충돌로 멈추고, 잘못된 JSON·알 수 없는 링크·알 수 없는 버전은 덮어쓰지 않습니다. 임시 파일에 쓰고 다시 읽어 검증한 뒤 대상 파일만 교체합니다.

English: type `/mapping` (or `/mapping backend`) in the pi terminal to see, for all 12 roles, the regular models and ratio, the backups, the scope in force (default, this PC, this session, separate task config) and the limits (login needed, limit wait, not registered, decided per task). Outside a terminal it only prints a short note. Viewing makes no model request, network call, task, rotation turn or file write.

- Keys: list `↑↓` move, `Enter` edit, `Esc` close (asks before dropping edits). Edit `Space` add/remove, `u`/`d` order, `1`-`9` regular weight (none means backup), `r` regular/backup, `l` link normal and hard, `Tab` switch stage, `Enter` go to save, `Esc` back.
- Scopes: **this session only** applies from this session's next new task, lives in memory and is gone on exit, session switch or reload. **Keep on this PC** changes only that role in `~/.pi/agent/role-model-table.json` and survives a restart. Both apply from the next new task; running tasks and their recorded conversations and models are unchanged. A resume keeps the existing policy of re-checking the allowed candidates at that time, so a model removed from the role by a save is not authorized again on resume (only a recorded model that is still an allowed candidate is kept). The before and after and the scope are shown and confirmed once more before anything is applied.
- Undo: **release session change** drops the session change only; **restore default** removes that role's `hard`, `other`, `rotation` and `rotationOrder` (its `effort` and every other role stay).
- `roles.<role>.rotationOrder` of the personal file is an ordered array of `[model id, weight]` pairs that replaces the role's whole rotation (an empty array means sequential, no rotation). Without it the old merge applies (objects merge key by key, arrays replace). A weight is an integer from 1 to 9; a larger one reads as no rotation before any slot is made. The pair order is kept even for numeric-looking model ids, and a personal table read on its own (no usable shipped table) is read by the same rule.
- Safety: only model ids of the table are offered (within the role's CLI list; a reviewer takes upper models only); login, limits, write permission, review independence, company limits and a separate task config still win. A save stops with a conflict when another window changed the file, and bad JSON, an unknown link or an unknown version is never overwritten. The save goes to a temp file, is reparsed and verified, and only then replaces the target file.

## 바꿀 때

사양서 1절이 바뀌면 표, `tests/role-model-table.test.mjs`의 `SPEC_1_1`·`SPEC_1_3`(사양서 문구에서 옮긴 기준값), 이 문서를 같은 PR에서 함께 고칩니다. 모델 id를 추가하면 시험의 `KNOWN_MODEL_IDS`도 늘립니다.
