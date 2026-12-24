# Xiegent harness: claude-harness 이식 설계 (오버엔지니어링 제거)

> 상태: 대체됨(2026-11-05 확인). 이 문서의 `/harness`, `.xiegent/plan.json`, `harness check/lock/commit` 은 구현되지 않았고, `skills/dev-team`, `skills/tdd` 가 그 역할을 맡는다(`xiegent-gate`의 `parallel_plan`도 맡았으나 2026-12-22에 없앴다). 기록으로만 남긴다.

근거: Gemini 조사 C-overeng + explore t4(prompts), t5(hooks/skills), t6(CLI/worker), t7(lifecycle). 원본은 비공개 claude-harness 저장소의 f26bcb1.

## 지킬 핵심 가치

한 번 승인 → 위임 작업이 자율 진행 → 실제 테스트 명령으로 판정 → 독립 리뷰 → 반영.
LLM의 "다 했다"는 주장이 아니라 종료 코드가 판정한다.

## 규모

- claude-harness: `src/` 약 15k LOC(harness 9.2k, lib 4.9k, tools 0.9k) + 프롬프트 30여 개 + 벤더링 스킬 300여 파일.
- Xiegent 목표: 확장 1개(약 600 LOC) + 프롬프트 3개(lead 템플릿, coder, reviewer). 자식 실행은 이미 있는 `xiegent-task`를 쓴다.

## 대응표

| claude-harness | 판정 | Xiegent |
|---|---|---|
| `prompts/lead.md` (7.5k자) | 유지, 압축 | pi 프롬프트 템플릿 `/harness <요청>`. 요청할 때만 들어가므로 평소 비용 0 |
| CLI 어댑터 4종(opencode, vendor-a, codex, claude), `proc.ts`, XDG·auth 복제, `worker-plugin.ts`, `reviewer-hook.ts` (~2.8k LOC) | 삭제 | `xiegent-task` (자식 pi 프로세스, 도구 허용 목록, 재시도·fallback) |
| `config/routing.json` (모델명이 박힌 역할) | 삭제 | `xiegent-task.json` 매핑 (사용자가 지정) |
| `coder-glm` / `coder-deepseek` / `coder-vendor-a` / `frontend-kimi` (99% 동일) | 통합 | 코더 규율 하나 + 기존 카테고리(`quick`, `deep`, `visual-engineering` …) |
| `review-sol` / `review-opus` (90% 동일) | 통합 | `reviewer` 에이전트 하나. 루브릭은 `review-*` 스킬 + jev-review 증거 규칙 |
| `explore-gemini` / `research-gemini` | 대체 | 기존 `explore` / `librarian` |
| `prompts/calibration/*` (모델 이름 문자열로 분기) | 삭제 | 모델 튜닝은 사용자 매핑(model, thinking) |
| 카테고리 13개(`.gpt.md` 분기) | 대체 | 기존 카테고리 9개 |
| `worker-skills/harness-worker` (코더 프롬프트와 중복) | 통합 | 코더 프롬프트 하나 |
| `plan.json` + 검증(DAG, 병렬 태스크 `owned_files` 겹침, `test_files ⊂ owned_files`) | 유지 | `.xiegent/plan.json`. 구조 오류만 코드로 검사, 크기 한도(R17)는 lead 지침으로 |
| 상태: plan 8개, task 7개 | 축소 | plan: `draft → approved → done`. task: `pending → tests → locked → verified → committed`, `blocked` |
| `harness check` (스택 6종 자동 감지, format/analyze/test/scan) | 유지·축소 | `.xiegent/check.json` 명령 + node/python 자동 감지. `red`/`green`. scan: 소유 밖 변경, 잠긴 테스트 해시, 보호 설정, 시크릿 |
| `harness lock` (sha256) | 유지 | 동일 |
| git worktree + 통합 브랜치 + merge + cleanup + 파일 락 | **결정 1** | 아래 |
| Jev 섀도 판정 (~1.7k LOC, 결정에 영향 없음) | 삭제 | — |
| human-wiki 데몬 | 삭제 | — |
| 대시보드 HTTP 서버 (~1k LOC) | 삭제 | TUI 상태줄 |
| 리뷰 반박 최대 2회 → 사용자 에스컬레이션 | 유지 | 프롬프트 규칙 + 상태 필드 하나 |
| `harness ship` (main으로 push) | **결정 2** | 아래 |
| `pre-shell-guard` (`git push`, 파괴적 git 차단) | 유지 | `tool_call` 가드 |
| `pre-edit-guard` (잠긴 테스트, 보호 설정) | 유지·확장 | 자식에도 적용 + 소유 파일 밖 쓰기 차단 |
| `stop` 가드 (계획 진행 중 종료 차단) | 유지 | `agent_before_settle`. 진행 없으면 2회 후 통과 |
| `session-start` 9k자 주입, `user-prompt` 매 턴 TURN_NOTE | 삭제 | 필요할 때 `harness status`로 조회 (캐시 안정) |
| 텔레메트리 훅, metrics, import 도구 | 삭제 | — |
| `run-wave` 병렬 풀 | 삭제 | `task` 배치 병렬 + `maxConcurrent` |
| `EVIDENCE_RECORDED` 영수증 + 넛지 3회 | 단순화 | 워커 최종 보고 형식만. 진짜 증거는 `check` |
| 벤더링 스킬(frontend 175, programming 82, browsing 53 파일) | 보류 | 필요한 규칙만 나중에 스킬로 |

## Xiegent 흐름

1. `/harness <요청>` → lead가 explore/librarian으로 사실 확인 → `.xiegent/plan.json` 작성 → `harness plan` 검증 → 태스크 2개 이상이면 plan-reviewer → 한국어 브리핑.
2. 사용자 승인 → `harness approve`. 이후 끝날 때까지 질문 금지(에스컬레이션만 예외).
3. 태스크마다(의존 순서대로, 소유 파일이 안 겹치면 병렬):
   1. `task`(카테고리, `harness_task: T1`, 단계 tests) → 워커가 실패하는 테스트 작성
   2. `harness check T1 red` → lead가 "맞는 이유로 실패"하는지 확인 → `harness lock T1`
   3. `task`(단계 impl) → `harness check T1 green`. 실패하면 같은 작업에 원문 출력과 함께 fix. 3회 실패하면 재분할
   4. `harness commit T1` (그 태스크의 소유 파일만 커밋)
4. `harness check --all` → `reviewer` → fail이면 고치거나 증거로 반박(최대 2회) → pass면 완료 보고.

작은 수정(T0)은 계획 없이 lead가 직접 고친다(원본 lead.md의 tier 규칙 유지).

## 프롬프트 기준

lead 템플릿, coder, reviewer 프롬프트는 `prompt-standards.md`를 따른다. 특히 규칙 11(의무 체크리스트 금지), 23(절차는 프롬프트에 두고 게이트는 최소로), 26(개정마다 전후 실행 비교). 원본 lead.md(7.5k자)의 MUST/NEVER 나열은 이유 설명형으로 바꾼다.

## 결정이 필요한 것

1. 격리 방식
   - A(추천): 공유 작업 트리 + 자식의 소유 파일 가드. worktree, 통합 브랜치, merge, cleanup, 파일 락이 전부 빠진다.
   - B: 태스크별 git worktree(원본 방식). 병렬 빌드·테스트 충돌까지 막지만 코드가 약 2배다.
2. 마무리
   - A(추천): 로컬 커밋까지. push는 사용자가 한다.
   - B: 리뷰 pass 시 자동 push(원본은 main으로 push).
3. 모델 매핑(사용자 영역): `coder` 작업에 쓸 카테고리 모델, `reviewer` 모델. 비워두면 세션 모델을 상속한다.
