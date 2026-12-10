# Glossary

xiegent의 도메인 용어. 코드와 문서, 아키텍처 검토는 이 이름을 그대로 쓴다.

## 하위 작업(task)

**사전 가드 (pre-guard)**: 리드가 `task`를 부를 때, 하위 작업을 띄우기 전에 부모 프로세스에서 위임을 검사하고 막는 규칙. split·parallel·skill 가드와 thinking 상한·덮어쓰기, 병렬 편집자에게 붙는 scope 블록 생성이 여기에 속한다. 모듈: `extensions/xiegent-task/pre-guards.ts`.
_피할 말_: 디스패치 검사, 위임 필터.

**자식 가드 (child guard)**: 하위 작업 프로세스(`PI_TASK_DEPTH>0`) 안에서 그 작업자의 도구 호출을 막는 규칙. 맡은 파일 밖 편집, 편집 잠금, bash 허용 목록, devops 외 git 쓰기, 최종 보고 형식이 여기에 속한다. 부모가 넘긴 환경값을 읽어 등록된다. 모듈: `extensions/xiegent-task/child-guards.ts`.
_피할 말_: 하위 훅, 워커 제한.

**모델 휴식 (rest)**: 사용 한도(429 등)에 걸린 모델은 30분 동안, 키가 거절된 모델은 세션이 끝날 때까지 쉬게 하고, 그동안 대체(fallback) 모델로 재시도한다. 휴식 기록은 모든 하위 작업이 함께 쓰고, `/reload` 때 다음 인스턴스로 그대로 넘어간다. 모듈: `extensions/xiegent-task/retry.ts`.
_피할 말_: 쿨다운, 블랙리스트.

**자식 환경 (task env)**: 부모가 하위 작업 프로세스에 넘기는 `PI_TASK_*` 환경값 묶음. 이름, 쓰기(직렬화), 읽기(해석), "자식인가" 판정을 한 모듈이 맡는다. 모듈: `extensions/shared/task-env.ts`.
_피할 말_: 자식 설정, 작업 변수.

**난이도 판정 (difficulty)**: 하위 작업 프롬프트를 Jev가 한 번 판정해 thinking 수준과 모델(simple 경로 여부)을 함께 정한다. 모듈: `extensions/xiegent-review/jev/difficulty.ts`.
_피할 말_: 라우팅 질문, 난이도 분류기.

**우편함 (task mailbox)**: 리드 세션과 백그라운드 하위 작업 프로세스가 작업별 디렉터리의 questions·answers·reports·inbox 파일로 질문, 답변, 중간 보고, 추가 지시를 주고받는 비동기 통신 통로. 이미 본 항목은 커서로 추적한다. 모듈: `extensions/shared/task-mailbox.ts`, `extensions/xiegent-task/child-comm.ts`.
_피할 말_: 양방향 통신, 메일박스, IPC.

**인계 (handoff)**: `/reload`로 사라지는 인스턴스가 실행 중인 백그라운드 작업과 모델 휴식 기록을 `globalThis`의 `HANDOFF_KEY`에 맡기고, 새 인스턴스가 `session_start`에서 이어받는 상태 보존 방식. 모듈: `extensions/xiegent-task/task-registry.ts`.
_피할 말_: 파킹, 스태시, 입양.

**유휴 정리 (idle closer)**: 완료 뒤 추가 지시를 기다리며 살아 있는 자식 프로세스를, 완료 알림을 본 리드 턴이 끝났거나 `keepAliveMs`(기본 600,000ms)가 지났을 때 닫는 수명 정책. 모듈: `extensions/xiegent-task/idle-closer.ts`.
_피할 말_: 유휴 종료, 자동 닫기, keep-alive 타이머.

**자동 리뷰 루프 (auto-review loop)**: 기본 꺼짐이며 `XIEGENT_AUTO_REVIEW=on`일 때만 도는, 구현 작업(backend·frontend·planner) 하나와 그 숨은 리뷰어가 PASS가 나거나 라운드 상한에 닿을 때까지 구현→검사→리뷰→수정을 되풀이하는 묶음. 루프마다 기록 하나가 구현 작업 id로 저장되고, 기록은 `globalThis`에 있어 `/reload`를 넘긴다. 기록을 만들고(`openLoop`) 찾고(`findLoopByRevId`·`findLoopByAnyTaskId`) 주인 없는 것을 지우는(`dropLoopsWithoutTask`) 일은 한 모듈이 맡는다. 모듈: `extensions/xiegent-task/auto-review.ts`.
_피할 말_: 리뷰 세션, 검증 루프, 페어.

## 작업 계획

**병렬 게이트 (parallel gate)**: 리드가 첫 파일 수정이나 구현 역할 위임 전에 `parallel_plan`으로 작업 부분·역할·파일·의존성을 선언하게 하고, 계획에 없거나 아직 준비되지 않은 수정을 막는 규칙. 모듈: `extensions/xiegent-guard/gate/gate.ts`, `extensions/xiegent-guard/gate/index.ts`.
_피할 말_: 병렬 가드(그 이름은 단독 위임에 역할 예외나 20자 이상의 `single_reason`을 요구하는 사전 가드), 계획 가드.

## 셸 명령

**bash 해석 (bash parse)**: bash 명령 문자열을 구간(segment)마다 단어·redirect·heredoc·명령 치환으로 나눈 결과. 병렬 게이트, 읽기 가드, 자식 가드가 모두 이 결과 하나로 판정한다. 모듈: `extensions/shared/bash-parse.ts`.
_피할 말_: 토크나이저, 셸 파서(각 확장의 개별 구현을 가리킬 때).

**bash 분석 (bash analyze)**: bash 해석 결과 위에서 `sudo`·`env`·`timeout` 같은 래퍼를 벗겨 실제 명령을 찾고, `sh -c`·`eval`·`node -e`·`find -exec` 등이 셸에 다시 해석시키는 코드를 뽑는 의미 분석 층. 모듈: `extensions/shared/bash-analyze.ts`.
_피할 말_: bash 가드, 래퍼 추출기, 셸 파서.

## 기억(memory)

**모델 자식 실행 (model child run)**: 도구 없는 pi 자식 하나를 띄우고 마지막 assistant 글을 돌려받는 실행 하네스. Reflection·tidy·wiki ingest가 함께 쓴다. 모듈: `extensions/xiegent-memory/model-child-run.ts`.
_피할 말_: reflection runner, tidy 하네스.
