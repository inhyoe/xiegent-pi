# ADR-0003: 게이트와 읽기 가드의 sed/awk 판정과 명령 전개는 합치지 않는다

- 상태: 채택
- 날짜: 2026-10-26

## 맥락

아키텍처 검토에서 남은 후보 두 개가 있었다. ① `extensions/xiegent-gate/gate.ts`의 sed/awk 판정(`sedArgsReadOnly`, `awkArgsReadOnly`)과 `extensions/xiegent-reads/bash-guard.ts`의 sed/awk 쓰기 판정(`sedWriter`, `awkWriter`)을 공용 모듈로 합치는 것. ② 게이트가 자체 재귀(`splitSegments`·`findSubstitutions`·`tokenizeWords` 위에 `segmentIsReadOnly` 재귀)로 명령을 전개하는 것을 `extensions/shared/bash-analyze.ts`의 공용 의미 분석 헬퍼(`reinterpCodes` 등)로 교체하는 것.

같은 시기에, 손수 만든 redirect 원문 스캔(`hasAllowedRedirectionsOnly`)은 `parseBash`의 `redirects`로 교체했다. 그쪽은 순수 구문 정보라 의미가 하나뿐이기 때문이다.

## 결정

위의 두 후보는 하지 않는다.

## 이유

- sed/awk 판정은 목적이 반대다. 게이트는 "읽기 전용인가"를 boolean으로 판정한다(쓰기가 조금이라도 있으면 차단). 읽기 가드는 "보호 대상 소스 파일에 쓰는가"를 판정하며 쓰기 대상 경로를 추출한다(대상 밖 쓰기는 허용). 하나로 합치면 모드를 가르는 분기와 반환값 포장이 생겨 양쪽 다 읽기 어려워진다.
- 양쪽 모두 동결 기준판과의 차등 시험(게이트는 `tests/fixtures/gate-bba9a48`, 읽기 가드는 `tests/fixtures/bash-guard-7c5a3dd.ts`)으로 "덜 막지 않음"을 증명한다. 공통화가 판정을 한 글자라도 바꾸면 두 오라클을 동시에 만족시켜야 해 위험이 이득보다 크다.
- 게이트의 재귀는 판정 정책과 붙어 있다. 치환 본문을 다시 `isReadOnlyBash`로 판정하는 것이 게이트의 의미 그 자체이고, `bash-analyze`는 가드들이 쓰는 "실행될 명령 열거" 의미 층이라 반환 형태와 깊이 예산의 가정이 다르다. 교체하면 게이트 정책을 분석기의 형태에 맞춰 다시 써야 하며 얻는 것은 코드 줄 수뿐이다.
- 실제로 공유되는 층은 이미 공유되고 있다. 구문 해석은 전부 `extensions/shared/bash-parse.ts` 하나가 맡고(GLOSSARY의 "bash 해석"), 이번에 redirect 판정까지 그 결과 위로 올라왔다. 남은 중복은 판정 의미가 다른 부분뿐이다.

## 결과

게이트와 읽기 가드의 sed/awk 판정, 명령 전개 방식은 따로 유지한다. 앞으로 아키텍처 검토는 이 두 후보를 다시 제안하지 않는다. sed/awk 인자 해석에 버그가 생겨 두 곳을 같은 방식으로 고치는 일이 반복되면(같은 수정이 두 번 이상), 그때 인자 해석 헬퍼만 떼어 공유하는 것을 다시 검토한다.
