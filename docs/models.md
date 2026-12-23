# 역할별 모델과 고른 근거

README의 '역할별 모델' 절에서 옮긴 설명입니다(2026-11-17). 쓰는 데 알 필요는 없고, 왜 이 모델이 이 역할을 맡는지 찾을 때 봅니다. pi 단독(모드 A)과 Orca 창 리드(모드 B)의 실제 역할 라우팅 기준은 `config/role-model-table.json`이며(`docs/role-model-table.md`가 상세 규칙을 설명합니다), `config/xiegent-task.json`은 모드 C·D와 표가 라우팅하지 못하는 역할의 기본 매핑입니다.

## 2026-12-11 역할 표 배치와 근거 (`config/role-model-table.json`)

소유자 결정(2026-12-11)에 따라 코딩 역할에는 Opus·Astra 같은 고급 모델과 agy Claude 모델(`agy-claude-*`)을 넣지 않고 Neon·Sonnet·Sol·Terra·DeepSeek을 쓰며, 리뷰어·검증자는 Opus·Astra·Neon 3사로 고정했습니다. 2026-12-22부터는 네이티브 Neon의 사용량이 다 되거나 시작에 실패하면 같은 Neon을 agy(`agy-gemini-4-neon`)로 먼저 실행하고, `cross-review` 범주도 agy Neon을 첫 대체로 씁니다(`docs/role-model-table.md`의 2026-12-22 절). 역할 표에서 정한 추론 수준과 실행할 때의 상한은 다릅니다. Pi 하위 작업은 표나 난이도 판정에서 `max`를 받아도 최대 `xhigh`로 실행합니다.

### 근거: Vals Terminal-Bench 4.0 (2026-12-08, 같은 하네스 mini-swe-agent)

| 모델 | 점수 | 과제당 비용 | 과제당 토큰 |
|---|---|---|---|
| Opus 5.5 | 65.15% | $12.04 | 28.27M |
| Sonnet 5.5 | 64.14% | $10.75 | 58.53M |
| Astra 6.2 | 63.13% | $4.69 | 3.10M |
| Neon | 61.62% | $6.42 | 16.34M |
| Sol 6.2 | 60.61% | $1.13 | 3.24M |
| Terra 6.1 | 49.49% | $2.16 | 16.82M |
| DeepSeek V4.1 Flash 1017 | 31.82% | $0.54 | 39.65M |

- **6.3 전환 메모 (2026-12-11):** 역할 표의 Astra는 새로 출시된 `gpt-6.3-astra`(pi 1.10.0 번들 `openai`·`openai-codex` 등록)로 전환했습니다. 위 표는 2026-12-08 기준 Astra 6.2 실측 기록이며, `gpt-6.2-sol`은 6.3 미출시로 그대로 유지합니다.
- **측정 thinking:** 각 모델의 최고 설정입니다. Vals 모델 페이지 기준으로 Opus·Sonnet은 `Compute Effort: max`, Astra·Sol·Terra·DeepSeek은 `Reasoning Effort: max`, Neon은 `xhigh`입니다(2026-12-11 확인). 다만 페이지에 "Some benchmarks may use different provider and parameters"라고 적혀 있고, Terminal-Bench 4.0 한 벤치마크만의 설정은 확인하지 못했습니다.
- **Gemini 하위 작업의 상한:** `google-ai-ultra`, `google`, `google-vertex`의 Gemini 4 Neon·Hydrogen은 `xhigh`까지 허용합니다. 단, 실행 중인 공식 Pi가 1.6.0 이하로 확인되면 `google`과 `google-vertex`만 `high`로 제한합니다. `max`는 해당 상한으로 낮추고, `high` 이하 요청은 그대로 둡니다. 그 밖의 Gemini는 기존 `high` 상한을 유지합니다. `agy`는 별도로 모델 이름의 접미사를 사용합니다.
- **벤치마크 해석:** Jev 판정 기록(12-06~12-10: ordinary→medium 107, mechanical→low 77, hard→max 66, ordinary→high 43)은 실행 직전의 상한 적용 전 값입니다. 실제 하위 작업의 추론 수준에서 위 순위가 유지되는지는 확인하지 않았습니다.

- **Terra 대신 Sol:** Terra는 Sol보다 점수가 낮고(49.49% vs 60.61%) 과제당 토큰이 약 5배(16.82M vs 3.24M)여서, 토큰당 단가가 Sol의 1/2인 Codex 크레딧 기준에서도 과제당 비용이 더 듭니다. 그래서 코딩 역할에는 Terra 대신 Sol을 넣었습니다. 다만 explore·librarian·qa는 소유자 결정(2026-12-11, "정말 어려운건 terra로", "Terra max")으로 보통 일은 DeepSeek, 어려운 일은 Terra를 쓰며 둘 다 max입니다.
- **리뷰어 순번과 thinking:** 소유자 결정(2026-12-11)으로 `reviewer`는 Opus → Astra → Neon 같은 비율 순번(`rotation` 1:1:1)으로 구현과 다른 회사의 독립 후보를 번갈아 씁니다. Codex 공식 문서(`developers.openai.com/codex/pricing`) 기준 Standard Business 5시간 추정 사용량이 Astra 6~50, Sol 17~180 메시지로 Astra 한도가 가장 빨리 닳으니 지켜봅니다. thinking은 `effort.byModel`로 Opus high, Astra xhigh, Neon xhigh입니다(역할 기본 `range` `high..xhigh`).
- **역할별 배치 요약:**
  - `backend`·`debugger`·`planner`·`devops`: 각 역할은 새 하위 작업마다 Sol ↔ Neon을 1:1로 교대합니다(hard·other 공통). 한쪽만 쓸 수 있으면 그 모델, 둘 다 못 쓰면 Sonnet입니다. Sol high..max, Neon high..xhigh, Sonnet max이며 planner만 모델에 관계없이 xhigh로 고정합니다.
  - `frontend`·`designer`: hard·other 모두 Sonnet → Neon (Sonnet max, Neon high..xhigh)
  - `explore`·`librarian`·`qa`: hard Terra → DeepSeek / other DeepSeek → Terra (`fixed` max)
  - `reviewer`·`verifier`: Opus·Astra·Neon 3사 고정 (Opus high, Astra·Neon xhigh; `reviewer`만 1:1:1 `rotation`)
  - `security-reviewer`: Fable 5.2 → Opus (`fixed` xhigh, 유지)

## 기본 매핑(`config/xiegent-task.json`)과 초기 근거 (2026-11-12 기록)

아래 점수는 초기 기본 매핑(`config/xiegent-task.json`, 모드 C·D 및 표 미라우팅 역할)을 고른 근거이며, 열마다 한 기관이 발표한 값입니다(2026-11-12 확인). Vals 열은 모든 모델을 같은 하네스로 재고, AA 열은 모델마다 에이전트와 effort가 다릅니다.

| 모델 | 맡는 역할 | Terminal-Bench 4.0 (Vals) | Coding Agent Index (AA) |
|---|---|---|---|
| Claude Opus 5.6 | 리드·planner·backend·reviewer·debugger (security-reviewer 대체) | — | — |
| Claude Opus 5.5 | (이전 버전, 점수 참고) | 65.2 | 61.7 |
| Claude Fable 5.2 | security-reviewer | 65.2 | — |
| Claude Sonnet 5.6 | frontend·designer (planner·backend·reviewer·debugger·explore·librarian·devops·qa 대체) | — | — |
| Claude Sonnet 5.5 | (이전 버전, 점수 참고) | 64.1 | 59.3 |
| DeepSeek V4.1 Flash (1017판) | explore·librarian·devops·qa | 31.8 | 46.3 |

- 출처: [Vals Terminal-Bench 4.0](https://www.vals.ai/benchmarks/terminal-bench-4)(Mini-SWE-agent 하네스, 2026-11-09 측정), [Artificial Analysis Coding Agent Index](https://artificialanalysis.ai/agents/coding-agents)(Claude Code·Codex·DeepSeek Harness·Antigravity SDK로 측정, Gemini만 effort High이고 나머지는 Max). 회사 발표값은 하네스가 달라 섞지 않았습니다(예: Opus 5.5 Terminal-Bench 4.0은 Anthropic 발표 66.4, Vals 65.2).
- 기본 매핑(2026-11-29, Xiegent-Pi 분리 스펙(비공개 설계 문서)의 결정 D6, `config/xiegent-task.json`): Anthropic과 Command Code DeepSeek만 씁니다. 모드 A·B에서는 위 `config/role-model-table.json`이 우선 적용되고, 모드 C·D와 표가 라우팅하지 못하는 역할에서만 이 기본 매핑을 씁니다. 깊은 추론이 필요한 역할(planner·backend·reviewer·debugger)은 Opus 5.6 xhigh가 맡고 실패하면 Sonnet 5.6으로 넘어갑니다. security-reviewer는 Fable 5.2 xhigh, 실패하면 Opus 5.6입니다. UI 구현·디자인(frontend·designer)은 Sonnet 5.6 xhigh이고 대체가 없습니다. 싸고 빠른 대량 작업(explore·librarian·devops·qa)과 기억 반성·정리(`config/xiegent-memory.json`)는 DeepSeek V4.1 Flash Fast가 맡고, 기본 매핑에서는 실패하면 Sonnet 5.6으로 넘어갑니다. 모델별 동시 개수·thinking 규칙(`modelRules`)은 비웠습니다.
- 뺀 것: Gemini 3.8 Flash 대체(explore·librarian·devops·qa). live pi 설정에 그 공급자 패키지가 없고, Antigravity 공식 모델 문서는 Gemini 3.8 Flash가 2026-11-30에 빠진다고 적습니다(원문 인용과 주소는 비공개 설계 문서 2.2절). Gemini 4 Neon·Hydrogen·Carbon은 Antigravity Ultra 계정 정지로 2026-11-24에 뺐습니다(#278; 이후 네이티브 `google-ai-ultra/gemini-4-neon`으로 역할 표에 복귀). 그 전의 배치와 근거는 이 파일의 git 기록(`git log -p -- docs/models.md`)에 있습니다.
- 점수만으로 정하지 않았습니다. security-reviewer는 구현 리뷰와 다른 모델인 Fable 5.2가 봅니다. Mythos 5.2는 Fable 5.2와 같은 모델이지만 Anthropic 인증 프로그램(Cyber Verification Program 등)을 통과한 조직만 쓰므로 공개 설정은 Fable 5.2를 씁니다. Fable 5.2 행의 AA 값은 없습니다. Sonnet 5.5는 위험도 높은 보안 작업에서 Sonnet 5로 내려가므로(Anthropic 발표) 보안 리뷰에 쓰지 않습니다. 쉬운 일은 싼 모델에 맡기고, librarian은 읽기·검색 위주라 점수보다 비용과 1M 문맥을 봤습니다. OpenAI 모델(Sol·Astra·Terra)은 역할별 모델 표(`config/role-model-table.json`)에 들어 있으며 모드 A·B에서 라우팅에 쓰입니다(배포 표는 공식 ChatGPT 구독 경로 `openai-codex/*`를 씁니다. 다른 경로를 쓰려면 `~/.pi/agent/role-model-table.json`에 `models.<id>.pi`를 적습니다; 설명: `docs/role-model-table.md`).
- DeepSeek은 Command Code 크레딧이 떨어져 2026-11-14부터 보류했다가, 구독을 다시 연 뒤 사용자 결정(2026-11-18)으로 되돌렸습니다. 크레딧 소진 오류(400 `You have insufficient credits`)도 사용량 초과로 보아 다음 모델로 바로 넘깁니다(`extensions/xiegent-task/retry.ts`). 2026-11-13에는 DeepSeek이 그 작업의 마지막 대체 모델이라 넘어갈 곳이 없어 작업이 실패했습니다. 기본 매핑(`config/xiegent-task.json`)에서는 DeepSeek을 쓰는 역할마다 Sonnet 5.6이 다음 대체이고, 역할 표(`config/role-model-table.json`)에서는 explore·librarian·qa의 보통 일(other)이 DeepSeek → Terra, 어려운 일(hard)이 Terra → DeepSeek입니다(둘 다 max).
- DeepSeek은 1017판 값입니다. Command Code의 `deepseek-v4.1-flash-fast`가 1017판인지는 확인하지 못했습니다(카탈로그 이름의 "latest"로 추정).
