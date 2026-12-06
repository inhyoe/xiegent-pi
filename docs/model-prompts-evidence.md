# 모델별 주의 문구의 근거

`config/model-prompts.md`의 줄마다 붙은 번호(`E-…`)의 근거입니다(2026-11-21 조사). 줄마다 서로 독립인 출처가 2개 이상입니다. 외부 출처는 기관이나 작성자가 달라야 하고, 내부 출처는 이 PC에서 날짜가 다른 세션이어야 합니다. 외부 인용은 리드가 2026-11-21에 원문 페이지를 열어 문구가 있는지 확인했습니다.

## 세션 기록 통계

`~/.xiegent/task-sessions/`의 하위 세션 739개(2026-11-07~21) 가운데 아래 표의 모델 7개, 481세션을 모델별로 셌습니다. 형식 교정은 하네스가 최종 보고가 역할 형식(`extensions/xiegent-task/agents/*.md`의 `final-format`)과 맞지 않아 다시 쓰게 한 세션입니다(`extensions/xiegent-task/child-guards.ts`의 `xiegent-task:format`). 스킬 보고 누락은 읽으라고 지시한 스킬을 최종 보고에 적지 않아 다시 쓰게 한 세션입니다.

| 모델 | 세션 | 형식 교정 세션 | 형식 교정 날짜 수 | 스킬 보고 누락 세션 |
|---|---|---|---|---|
| DeepSeek V4.1 Flash | 139 | 91 | 10 | 25 |
| Claude Sonnet 5.5 | 77 | 45 | 9 | 20 |
| Gemini 3.8 Flash | 151 | 40 | 9 | 1 |
| Gemini 4 Neon | 21 | 7 | 3 | 1 |
| Gemini 4 Hydrogen | 57 | 2 | 2 | 3 |
| Claude Mythos 5.2 | 24 | 2 | 1 | 0 |
| Gemini 4 Carbon | 12 | 3 | 3 | 0 |

같은 기록에서 두 가지를 더 셌습니다. 하나는 범위 밖 차단으로, 배정 파일 밖을 고치려다 가드(`child-guards.ts`의 "is outside the files assigned to you")에 막힌 세션입니다. DeepSeek 11세션(7일), Sonnet 4세션(4일), Hydrogen 3세션(2일)입니다. 다른 하나는 검사 없는 Verified로, 편집한 구현 세션 중 마지막 편집 뒤에 시험·타입 검사 명령을 돌리지 않고 `Verified`를 쓴 세션입니다. DeepSeek 2/8(2일), Sonnet 1/23입니다.

같은 형식(`Done:`·`Verified:`·`Open:` 줄)을 요구한 구현 지시문만 보면 첫 보고가 형식에 맞지 않은 세션은 Sonnet 18/24, DeepSeek 6/8, Hydrogen 0/21입니다. 교정 직전 본문을 모델마다 날짜가 다른 4개씩 열어 보니, 줄 머리를 번역하거나("- 완료:", "원인:", "작성:") 제목·굵은 글씨·번호 목록으로 바꾼 경우였습니다. 이 통계에는 리드 지시문이 역할 형식과 다른 첫 줄을 요구해 생긴 교정도 섞여 있습니다(예: 이번 조사 t1). 그래서 같은 지시문 종류 안에서 모델끼리 비교한 값을 함께 적었습니다.

## Claude Opus 5.5 (리드)

- **E-O1** 할 일이 남았는데 요약과 다음 단계 예고로 턴을 끝낸다.
  - 공식: https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-5 (발행일 미표기) "a long summary of what was done that closes by announcing the next step and has no tool call, so the next thing never starts"
  - 내부: 비공개 회고 3건(2026-11-15, 2026-11-18, 2026-11-10; 마지막 날의 리드 모델은 추정)
- **E-O2** 근거보다 강하게 단정한다(오류 이름, 검색 요약, grep 0건을 원인이나 부재의 증거로 씀).
  - 외부: https://github.com/anthropics/claude-code/issues/96771 (2026-09-24, Opus 5.5 명시) "stated things as fact without checking them … invented completion times"
  - 내부: 비공개 회고 5건(2026-11-06, 2026-11-12, 2026-11-15, 2026-11-16, 2026-11-19)
  - 충돌: Anthropic best-practices 문서는 "Opus 5 … verifies its own work well … verification instructions … can cause over-verification"라고 씁니다. 그래서 문구는 '검사를 더 하라'가 아니라 '본 만큼만 말하라'로 썼습니다.
- **E-O3** 하위 작업의 완료 보고를 도구 기록이나 파일 실재와 대조하지 않고 받는다.
  - 내부: 비공개 회고 2건(2026-11-04, 2026-11-14 "완료 알림 도구 줄은 read 14x, grep 1x뿐이었고 파일은 없었다")
- **E-O4** 사용자가 정한 형식(길이, 표 열)을 어기고 요청하지 않은 내용을 더한다.
  - 내부: 비공개 회고 2건(2026-11-12, 2026-11-13 "공수 열과 가산 공수표를 또 넣어")
- **E-O5** 하위 Claude에게 추론을 응답에 쓰라고 요구하면 안전장치가 거절한다.
  - 공식: prompting-claude-opus-5-5 "Requests that push the model to reproduce its internal reasoning in the response text might be declined", prompting-claude-sonnet-5-5 "If your prompts ask the model to include its reasoning in the response, remove those instructions"
  - 외부: https://github.com/anthropics/claude-code/issues/111336 (2026-11-20) 거절 78건(Fable 5.2 45건, Sonnet 5.5 28건, Opus 5.5 5건, 그중 하위 에이전트 37건)

## Claude Sonnet 5.5

- **E-S2** 요청하지 않은 시험, 문서, 보조 파일을 더한다.
  - 공식: https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-sonnet-5-5 "The model tends to add tests, documentation, and small supporting files … even when you don't ask for them."
  - 내부: 범위 밖 차단 4세션, 서로 다른 4일(위 통계). 차단된 편집이 모두 '요청 밖 추가'인지는 내용을 보지 않았습니다(추정).
  - 참고(이전 버전, 센 출처에 넣지 않음): https://arxiv.org/abs/2610.36346 (2026-10-26, Sonnet 4.6·Opus 4.8 대상) "Every model kept editing … resuming edits even after declaring the task complete"
- **E-S3** 최종 보고가 역할 형식과 맞지 않는다. 내부 통계상 형식 교정이 45세션, 9일이고, 구현 지시문에서는 18/24입니다(위 표).

## Claude Mythos 5.2 (= Fable 5.2)

- **E-M1** 할 일이 남았는데 "다음은 X를 본다" 같은 한 줄로 턴을 끝낸다.
  - 공식: https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-fable-5-2 "about half as many sessions ended with unfinished work that could have been continued"(권장 문구를 넣었을 때 줄었다는 서술로, 없으면 생긴다는 뜻). 같은 절의 권장 문구가 "You may meet ordinary obstacles like errors, timeouts, locked files, empty results or failing tools. Diagnose them first, and when they are not real blockers, work through t[hem]"입니다. 주입 문구의 둘째 문장은 여기서 가져왔습니다.
  - 내부: 비공개 메모(2026-11-13, t24·t25·t29 세 작업)

## Gemini 3.8 Flash

- **E-G1** 같은 파일을 15~25줄 조각으로 되풀이해 읽고, 진행하지 않는다.
  - 외부: https://discuss.ai.google.dev/t/183779 (2026-09-20) "the agent was inspecting slices of 15–25 lines repeatedly"
  - 외부: https://discuss.ai.google.dev/t/188526 (2026-10-12) "cycles through the same code snippets indefinitely", Google 담당자 답글 "If the agent reads the same file twice without making a change, stop it"
- **E-G2** AGENTS.md·GEMINI.md 규칙을 무시한다.
  - 외부: 183779 "agents.md/gemini.md doesn't matter", 188526 "I already had created rule files and agents files, didn't work from the start."
- **E-G3** 읽지 않은 파일을 읽은 것처럼 인용한다.
  - 공식: https://ai.google.dev/gemini-api/docs/whats-new-gemini-4-hydrogen "cuts fabricated claims by more than 5x compared to Gemini 3.8 Flash"
  - 내부: 비공개 회고(2026-11-13 "read 4번 … 인용 경로 34개 중 4개는 존재하지 않음", Flash 버전은 그날 설정상 3.8로 추정)
- **E-G4** 최종 보고가 역할 형식과 맞지 않는다. 내부 통계상 40세션, 9일입니다.

2026-11-24 Antigravity Ultra 계정이 정지돼 Gemini 4 Hydrogen·Neon·Carbon을 역할 매핑에서 뺐고, 세 모델의 블록(E-H1·E-N1·E-C1)도 `config/model-prompts.md`에서 뺐습니다. 아래 근거는 다시 쓸 때를 위한 기록입니다.

## Gemini 4 Hydrogen

- **E-H1** 멈출 곳에서 멈추지 않고 다음 단계로 넘어가거나 상대 차례를 대신 쓴다.
  - 외부: https://discuss.ai.google.dev/t/200270 (2026-11-13) "Hydrogen often proceeds with 2 or 3 consecutive prompts or steps without waiting for my feedback"
  - 외부: https://discuss.ai.google.dev/t/202021 (2026-11-18) "Hydrogen fails to terminate at the end of a turn"(200k 토큰 이상)

## Gemini 4 Neon

- **E-N1** 첫 줄 판정어(WROTE, PASS, FAIL)를 번역하거나 앞에 무언가를 붙인다("작성:", "설계서 작성:", "A: FAIL"). 내부 통계상 7세션, 3일(2026-11-19~21)입니다. 그중 3건("A:", "B:", "C:")은 리드가 붙인 구분 이름일 수 있습니다(추정).

## Gemini 4 Carbon

- **E-C1** 이미 읽은 것을 다시 읽고, 편집에 들어가지 않는다.
  - 외부: https://aiaulis.com/en/juttu/gemini-4-carbon-took-about-seven-times-as-many-steps-as-gpt-6-astra-2d4498111c50 (2026-11-20, Kernel 측정 보도) "Of the lines Carbon read, 39 per cent had already been read"
  - 내부: 비공개 회고(2026-11-14 "read 48·grep 8·ls 7이었고 write/edit는 0회")

## DeepSeek V4.1 Flash

- **E-D1** 계획 문구("Let me run", "Now let me …")를 되풀이하고 도구 호출도 답도 내지 않는다.
  - 외부: https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash/discussions/72 (날짜 미확인) "the model enters a repetition loop"
  - 외부: https://github.com/deepseek-ai/deepseek-recipe/issues/24 (2026-10-08) "It repeatedly announces that it will emit an answer or tool call, but produces neither."
  - 내부: 비공개 메모(2026-11-13 "도구 호출 없이 'Now let me ...' 같은 글만 쓰고 턴을 끝낸다")
- **E-D2** 답을 추론 안에만 쓰고 보이는 답은 비운 채 끝낸다.
  - 외부: https://github.com/anomalyco/opencode/issues/49673 (2026-09-18) "answer emitted only in reasoning (output=0, finish=stop)"
  - 외부: https://github.com/sgl-project/sglang/issues/48561 (2026-11-05) "natural EOS with unclosed reasoning produces a successful empty answer"
- **E-D3** 탐색에 예산을 다 써서 편집 전에 시간이 끝난다.
  - 내부: 비공개 회고 2건(2026-11-07 "출력 166k 토큰을 탐색·프로브에 쓰고 편집 직전에", 2026-11-03 "uiautomator dump 전체를 매 탭마다 읽고")
- **E-D4** 최종 보고가 역할 형식과 맞지 않는다. 내부 통계상 91세션, 10일이고, 같은 조사 지시문에서 DeepSeek은 13/13, Gemini 3.8 Flash는 16/42입니다.
- **E-D5** 마지막 편집 뒤 검사를 다시 돌리지 않고 `Verified`를 쓴다. 내부 통계상 편집한 구현 세션 8개 중 2개, 서로 다른 2일입니다. 외부 참고: https://github.com/cline/cline/issues/15003 (2026-10-10) "It made them up and handed them to me as findings." 이 글의 저자는 원인을 서빙 경로로 봅니다.
- **E-D6** 배정 파일 밖을 고치려 한다. 내부 통계상 범위 밖 차단이 11세션, 7일입니다.

## 넣지 않은 것

| 모델 | 유형 | 빠진 이유 |
|---|---|---|
| Opus 5.5 | 요청 밖 행동 | 사용자 규칙(묻지 말고 진행)과 부딪힘 |
| Sonnet 5.5 | 검사 없이 완료 보고 | 공식 문서는 low effort 조건, #104504는 모델 버전 미표기, 내부 기록 1/23 |
| Sonnet 5.5 | 끝나기 전 확인 질문 | Sonnet 5.5 출처는 공식 문서 1개(#90650은 Opus 5 보고) |
| Mythos 5.2 | 'never' 규칙을 절대 규칙으로 읽음 | 주입하면 금지 규칙이 약해짐 |
| Mythos 5.2 | 보안 작업 거절 | 요청 단계 거절이라 모델 문구로 못 막음 |
| Hydrogen | 실행 안 한 컴파일 성공 보고 | 출처 1개(200270) |
| Neon | 중복 읽기·근거 없는 주장 | Google 자사 개선 서술뿐 |
| Carbon | 요청 밖 작업, 시험 입력만 맞춘 풀이 | 각각 출처 1개 |
| DeepSeek | 지어낸 도구 결과 | 출처 1개(cline #15003), 저자는 서빙 경로 원인으로 봄 |
