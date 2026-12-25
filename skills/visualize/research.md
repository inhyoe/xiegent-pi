# visualize 리서치

oh-my-openagent 이식 요점 4가지.

1. 역할 분담: 이식 당시에는 페이지 제작을 frontend에 위임했으나, 지금은 리드가 1~5단계를 모두 직접 한다(9cfc9e1, `tests/visualize-skill.test.mjs`).
2. 자체 완결: 외부 네트워크를 불러오는 페이지는 거부한다. 스크립트·스타일·폰트·이미지를 인라인하고, 차트는 CDN 없이 손수 SVG로 그린다.
3. 테마 변수만: 색은 주입된 테마 변수(`--background`·`--chart-1`~`--chart-6` 등)만 쓰고, 고정 차트 높이와 HTML 축 라벨로 두 테마·두 너비에서 깨지지 않게 한다.
4. 보고 고치기: `html_preview` 4장(어두움·밝음 × 800px·390px)을 읽고 고친 뒤 `show_html_page`로 연다. 답에는 페이지에 없는 결론과 경로만 적는다.

이식 출처 대비표.

| 항목 | 처리 |
|---|---|
| 이식 원문, 도구 설계(네트워크 금지·테마 변수·미리보기 후 공개) | 유지 |
| 리드 계산→frontend 제작 위임 | 폐기(리드가 직접) |
| 계산 근거·주의점 표기 | 유지 |
| 빈·실패 상태 자체 문구, 스크립트 없이 읽힘 | 유지 |

전용 설계 계획과 실측 기록은 저장소에 없다.

- 근거: `skills/visualize/SKILL.md` 전체, `NOTICE.md`(oh-my-openagent `packages/omo-senpi/skills/visualize/SKILL.md` 이식 행), `README.md`(xiegent-visual + visualize 설명 항목)

갱신: 2026-12-25, 원본 `9980646`에서 `5ec6592`까지의 변경 중 막대 높이·범례 색·양끝 축 라벨 점검, HTML 막대, 덜 찬 기간 표시, 두 번째 출처 대조, 클래스 이름 범위를 옮겼다. 원본의 린트 스크립트와 데스크톱 전용 도구는 이 패키지에 없어 뺐다.
