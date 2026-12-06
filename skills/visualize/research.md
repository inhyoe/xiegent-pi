# visualize 리서치

oh-my-openagent 이식 요점 4가지.

1. 역할 분담: 리드는 데이터 계산(1단계)까지 하고, 페이지 제작(2~4단계)은 frontend 역할에 위임한다. 미리보기 스크린샷이 리드 컨텍스트를 채우지 않게 하기 위해서다.
2. 자체 완결: 외부 네트워크를 불러오는 페이지는 거부한다. 스크립트·스타일·폰트·이미지를 인라인하고, 차트는 CDN 없이 손수 SVG로 그린다.
3. 테마 변수만: 색은 주입된 테마 변수(`--background`·`--chart-1`~`--chart-6` 등)만 쓰고, 고정 차트 높이와 HTML 축 라벨로 두 테마·두 너비에서 깨지지 않게 한다.
4. 보고 고치기: `html_preview` 4장(어두움·밝음 × 800px·390px)을 읽고 고친 뒤 `show_html_page`로 연다. 답에는 페이지에 없는 결론과 경로만 적는다.

이식 출처 대비표.

| 항목 | 처리 |
|---|---|
| 이식 원문, 도구 설계(네트워크 금지·테마 변수·미리보기 후 공개) | 유지 |
| 리드 계산→frontend 제작 위임, 계산 근거·주의점 표기 | 유지 |
| 빈·실패 상태 자체 문구, 스크립트 없이 읽힘 | 유지 |

전용 설계 계획과 실측 기록은 저장소에 없다.

- 근거: `skills/visualize/SKILL.md` 전체, `NOTICE.md`(oh-my-openagent `packages/omo-senpi/skills/visualize/SKILL.md` 이식 행), `README.md`(xiegent-visual + visualize 설명 항목)
