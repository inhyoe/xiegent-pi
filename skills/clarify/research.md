# clarify 리서치

사용자 불만(2026-10-13): `/clarify`가 점수+틀에 박힌 질문만 내놓고, 뭐가 불명확한지 스스로 찾아 메우지 않는다.

## 기존 구현

- `extensions/xiegent-ux/clarify/index.ts`의 `clarifyInstructions`: 에이전트가 다섯 축을 Clear/Partial/Missing으로 판정하도록 지시한다.
- `extensions/xiegent-ux/clarify/index.ts`: `/clarify` 명령으로만 동작(자동 주입 훅은 제거함).
- `tests/clarify-command.test.mjs`, `tests/clarify-instructions.test.mjs`: 명령 동작과 지시문을 검증한다.

## 유사 사례

- 옛 service-check 스킬(지금은 visual-my-project로 합쳐짐)의 Play It Back: 에이전트가 먼저 조사해 되돌려 말하고 확인받는다.
- Aider Repo Map: 저장소를 먼저 압축 파악한 뒤 답한다(에이전트가 숙제 먼저).
- 2026 COMPSAC 지식그래프+LLM 아키텍처 복원: 정적 분석을 근거로 LLM이 빈칸을 메운다.

## 결론

질문 전에 저장소·문맥 스캔으로 빈 축을 스스로 채우고, 스스로 못 정하는 제품·설계 결정 1개만 묻는다.

추가 불만(2026-10-13): 답에 "내 요청이 명확한가"와 "뭐가 부족한가"가 없어 답답하다. 일반 메시지마다 훅이 돌아 대화가 계속 질문 모드로 끌려간다.

- `/clarify`를 칠 때만 동작한다. 일반 요청·후속 답변·피드백에는 아무것도 주입하지 않는다.
- 답의 첫머리는 항상 판정 블록이다: `명확한가: 예/아니오 - N/10` → `부족한 것:` 빠진 축마다 요청 문구를 근거로 한 줄(축의 일반 정의 금지) → `스스로 채운 것:` 저장소·문맥에서 찾은 것(추정은 추정이라 표시) → `질문:` 1개(다 채워졌으면 "없음 - 바로 진행").

## 회고 처방 근거

- 조사 범위 좁힘 표기: existing-project-scope-pi-only
- 질문형 제안은 답 먼저: question-taken-as-work-order
- 상품명+금액 표현 두 뜻 확인: price-phrase-two-readings
- 요청에 없는 열 빼기: stage-list-no-effort
- 산출 형식 미정이면 Clear 아님: stage-table-not-timeline
- 요구 대상 동작 표: target-not-working-proceeded
- 리드가 채운 축은 Partial: clear-axis-self-filled

## 레퍼런스 대조(2026-10-13)

정규식 점수기를 걷어내고 에이전트 판단으로 바꾸면서, 유사 도구의 방식을 대조했다.

| 항목 | 레퍼런스 | 결정 |
|---|---|---|
| 5축 판정 | spec-kit clarify: LLM이 Clear/Partial/Missing으로 분류(73행) | 채택 - 정규식 대신 LLM 축별 판단 |
| 질문 수 | spec-kit: 최대 5개 질문(130행) | 거절 - 사용자 요청에 따라 상한 없이 한 턴 1개 반복 |
| 선택지 제공 | spec-kit: 권장 옵션 + 선택지 표(154~165행) | 채택 - spec-kit 방식(권장 옵션 먼저 + 2~4개 선택지)에 직접 입력을 허용해 병행. 2026-10-13 사용자 요청 |
| 판정 블록 | 레퍼런스에 없음 | 유지 - 사용자 요청 |
| 답 기록 | spec-kit: `## Clarifications`에 기록(185행) | 채택 |
| 한 번에 1개 질문 | superpowers brainstorming: 예시 답 없이 1개(43행), "Options steer"(199행), HARD-GATE(179~193행) | 채택 - 1개 질문·HARD-GATE(선택지는 spec-kit 방식으로 별도 행 참조) |
| 흐름/스키마 | OpenSpec: explore→propose→apply→archive, change 폴더, Schemas의 Requirement/SHALL/Scenario WHEN-THEN | 형식만 채택 - Requirement/SHALL/Scenario. change 폴더 구조는 쓰지 않고 `<designDir>/YYYY-MM-DD-<slug>-design.md` 한 문서로 통일 |

기존 정규식 채점기는 `확인해` 같은 동사를 놓쳤다. 그래서 점수 대신 에이전트가 저장소를 읽고 축을 판단하는 쪽으로 바꿨다.

- 출처: spec-kit clarify https://github.com/github/spec-kit/blob/6c62e10d5ab1d676c557eb2d0cee86be52c893d2/templates/commands/clarify.md
- superpowers brainstorming https://github.com/obra/superpowers/blob/bb92a77741419a4ab5f06e711a283343f1ada0c3/skills/brainstorming/SKILL.md
- OpenSpec https://github.com/Fission-AI/OpenSpec/blob/9111a7654d7800391459431fff4eaf66e33a3d2e/README.md, schemas/spec-driven/schema.yaml

## 2026-12-09 경계선 질문 축소

- 분석: clarify 경계선 질문이 2주간 82회, 사용자 답 대기 17.3시간으로 대기 시간 최대 항목이다.
- 타 하네스 관행: superpowers SDD "Do not pause to check in", oh-my-claudecode AFK assumption protocol(가정을 적고 계속 진행).
- 결정: 되돌리기 어려운 경계선(배포·공개·삭제·외부 전송·결제·제품 방향)만 묻고, 나머지는 추천안을 채택해 '스스로 채운 것'에 (추정)으로 적는다. 라운드 최대 2번, 질문 1~4개.
