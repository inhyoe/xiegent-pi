# Xiegent: 외부 저장소 7개 적용성 평가

근거: Gemini(antigravity) 조사 보고서 `/tmp/research/reports/*.md` + explore 결과(pi-warden, jev-router). 2026-10-11.

## 공통 사실

- "Jev" = TypeSafe(typesafe.ai)의 분류 전용 모델(`jev-latest`). 7개 중 6개가 `TYPESAFE_API_KEY`로 외부 API를 직접 호출한다.
- 현재 환경에 `TYPESAFE_API_KEY` 없음.
- pi 1.1.0은 Jev를 classifier 모델로 이미 지원한다 (`docs/models.md` "Use classifier models": `ctx.modelRegistry.classify`, `registerVirtualModel`, 예제 `examples/extensions/jev-router.ts`). 별도 SDK·프록시가 필요 없다.

## 판정 요약

| 저장소 | 형태 | pi 1.1.0 | 영역 | 판정 |
|---|---|---|---|---|
| riposta/pi-jev | pi extension | 그대로 설치 가능 | MODEL-MAPPING(router가 `pi.setModel` 매 턴) + HARNESS(gate, watchdog) + OTHER(shield, prune) | 설치 안 함 |
| DevMortimer/pi-warden | pi extension, 16~18k LOC | peerDep `<1` 패치 필요 | 대부분 HARNESS(guard, stuck, done-check가 `triggerTurn`으로 턴 연장) + OTHER(secret masking, widget) | 설치 안 함, 일부 아이디어만 |
| gargpratyush/jev-router | Claude Code/Codex용 HTTP 프록시 | 불가(pi 아님) | 전부 MODEL-MAPPING | 해당 없음 |
| tamaratran/fast-jev-compaction | Claude Code plugin | 불가 | OTHER(compaction) + 외부 모델 호출 | 쓰지 않음 |
| GhalebDweikat/winnow | Claude Code plugin + Python 사이드카 | 불가 | OTHER(출력 축약) + 외부 모델 호출 + 상주 데몬 | 쓰지 않음 |
| devagrawal09/jev-review | 독립 CLI (TypeSafe SDK) | 해당 없음 | HARNESS(다단계 리뷰) + OTHER(루브릭) | 루브릭만 차용 |
| droidrun/mobile-jev | 독립 CLI + Next.js 스튜디오 | 해당 없음 | HARNESS(자체 에이전트 루프) + OTHER(기기 조작 primitive) | 보류(Android 자동화 필요 시) |

## 저장소별 핵심 근거

### pi-jev
- `router`가 `before_agent_start`에서 `pi.setModel()`/`setThinkingLevel()` 호출 (`src/modules/router.ts:303-310`): 사용자 모델 매핑을 덮어쓰고 prompt-cache를 깨뜨린다.
- 불명확한 지시일 때 `{ systemPrompt }` 반환으로 시스템 프롬프트 전체 교체 (`router.ts:288`).
- 프롬프트·셸 명령·툴 출력 샘플이 `api.typesafe.ai`로 전송된다.
- 쓸 만한 것: `shield`(툴 출력 시크릿 마스킹), `prune`(긴 출력 → 임시 파일 포인터). 단 pi bash 툴은 이미 긴 출력을 잘라 임시 파일로 저장한다.

### pi-warden
- 기본 `typesafe:false`면 완전 오프라인(정규식·규칙)으로 동작. 헤드리스(`-p`)에서는 `confirm`이 `steer`로 강등되어 멈추지 않는다 (`src/extension.ts:272, 2145`).
- 하지만 `agent_end`에서 done-check/cause-check 후 `triggerTurn:true`로 후속 턴을 만든다 (`extension.ts:2856, 2872`). 사용자의 하네스와 루프 제어가 충돌한다.
- `turn_end`마다 steer 메시지 주입 → 대화 중간에 메시지가 끼어 캐시 효율이 떨어진다.
- 파일 ~490개 중 실제 소스는 `src/` 65개. 나머지는 eval 트레이스·리포트·픽스처.
- 쓸 만한 것(OTHER): `src/redact.ts` 시크릿 마스킹 패턴. 파괴적 bash 패턴(`src/guard.ts:24-60`)은 하네스 가드 이식 때 참고(HARNESS).

### jev-router
- Claude Code/Codex의 HTTP 요청을 루프백 프록시로 가로채 `model` 필드를 재작성. pi 확장이 아니다.
- 사용자에게 유용한 규칙(MODEL-MAPPING 참고용): 컨텍스트 20k 토큰 초과 시 하위 모델로의 다운그레이드 금지(캐시 재생성 비용이 더 큼, `src/policy.mjs:51-53`). 분류기 신뢰도 < 0.3이면 현상 유지.
- pi에서 라우팅을 원하면 업스트림 `examples/extensions/jev-router.ts`(가상 모델, 1회만 전환)가 정답.

### fast-jev-compaction
- 오래된 툴 결과를 히스토리 중간중간에서 삭제 → prompt-cache prefix가 매번 깨진다. pi의 `session_before_compact` 규격도 아니다.

### winnow
- Claude Code `tool.call` 훅 + `127.0.0.1:47311` Python 사이드카 + 외부 판정 모델(Jev 또는 Claude Haiku). pi 규격 아님.

### jev-review
- 차용할 루브릭(리뷰어 역할 프롬프트로 이식):
  1. 결함 주장에는 diff hunk 증거가 "직접" 뒷받침해야 한다. 없으면 `noMatch`로 답한다 (`src/review/judgments.ts:153`).
  2. 스타일·네이밍·근거 없는 추측은 무시 (`judgments.ts:29-87`).
  3. 심각도 0~3, 2 이상만 차단(request changes). 위치 신뢰도 0.55 미만 증거는 버린다.
- claude-harness `skills/review-*`의 "path:line + 재현 경로 없으면 major 이상 금지" 규칙과 같은 방향이다.

### mobile-jev
- Mobilerun 클라우드(Android 전용) + TypeSafe 두 유료 계정 필요. ADB 불필요.
- pi에서 쓴다면 `run`(자체 루프, 하네스 중복) 말고 `observe`/`tap`/`swipe` primitive만 툴로 감싸야 한다.

## Xiegent에 반영할 것 (lead 영역)

1. 툴 출력 시크릿 마스킹: `tool_result`에서 로컬 정규식으로 마스킹. 모델 호출 없음. 참고: pi-warden `src/redact.ts`, pi-jev `shield`.
2. 리뷰어 루브릭: jev-review + claude-harness `review-*` 규칙을 하네스 이식의 reviewer 역할 프롬프트에 넣는다.

## 사용자 영역 참고 (결정은 사용자)

- 모델 라우팅을 원하면 pi 네이티브 가상 모델(`registerVirtualModel`) + jev-router의 "20k 초과 시 다운그레이드 금지" 규칙.
- 하네스 가드(파괴적 명령 차단, done-check)는 claude-harness 이식에서 함께 설계한다. pi-warden 통째 설치는 루프 제어가 겹쳐 권하지 않는다.
