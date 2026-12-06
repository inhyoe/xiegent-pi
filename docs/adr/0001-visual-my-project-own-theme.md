# ADR-0001: visual-my-project 렌더러는 자체 테마(`--vmp-*`)를 유지한다

- 상태: 채택 (2026-11-17 visual-my-project 스킬을 저장소에서 보관해 더 적용되지 않는다. 복원은 README '보관한 스킬' 참조)
- 날짜: 2026-10-24

## 맥락

아키텍처 검토(2026-10-24)에서 `skills/visual-my-project/render.mjs`가 `extensions/xiegent-visual/page.ts`의 테마 변수(`--background`, `--chart-*` 등)와 외부 참조 검사를 재사용하자는 후보가 나왔다. 두 곳이 색 체계를 따로 들고 있기 때문이다.

## 결정

합치지 않는다. `render.mjs`는 자체 `--vmp-*` 토큰 12개를 계속 쓴다.

## 이유

- visual-my-project 스킬의 목표는 "어느 프로젝트에서 돌려도 페이지 형식·배치·흐름도가 똑같이 보이는 고정 렌더러"다. `page.ts` 테마는 html_preview·show_html_page가 쓰는 범용 테마라 바뀔 때마다 이 스킬의 결과도 함께 바뀐다.
- `tests/visual-my-project-flowchart.test.mjs`는 `--vmp-*` 토큰만 쓰이는지와 SVG 문자열을 정확히 고정해 검사한다. 합치면 이 고정 검사의 의미가 사라진다.
- `render.mjs`는 외부 참조가 없는 정적 HTML만 만들고, 그 사실을 `tests/visual-my-project-render.test.mjs`가 검사한다. `page.ts`의 외부 참조 검사는 남이 쓴 HTML을 위한 것이라 여기서는 얻는 것이 없다.

## 결과

두 테마는 따로 관리한다. 범용 테마를 바꿔도 visual-my-project 페이지는 바뀌지 않는다. 앞으로 아키텍처 검토는 이 후보를 다시 제안하지 않는다.
