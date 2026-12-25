# 출처

- 원본: https://github.com/pbakaus/impeccable (frontmatter `version: 4.13.20`, `scripts/VERSION`: `0.1.55`, 태그 `skill-v4.13.20`, 커밋 `d2467a4db581015a38ace64c73ed188ce4e1fd00`).
- 라이선스: Apache-2.0, Copyright 2025 Paul Bakaus(`skills/ui-design/impeccable/LICENSE`, `NOTICE.md` 등재).
- 이관: 2026-12-13, 개인 overlay의 `ui-design/adapt` 폴더를 frontmatter `name: impeccable`에 맞춰 `skills/ui-design/impeccable`로 옮겨 복사(본문 변경 없음; `scripts/data/font-index.json`만 `public:check`의 1줄 길이 제한 통과를 위해 JSON 데이터 동치성을 유지하며 항목별 줄바꿈 포맷 적용). 부속 `reference/`, `scripts/`, `LICENSE` 함께 배포.
- 갱신: 2026-12-25, 4.5.2에서 4.13.20으로 올림. 그대로 가져온 것: `scripts/`(새 `engine-checksums.txt` 포함, `font-index.json`은 줄바꿈만 다름), `reference/critique-rubric.md`. 새 원본에 pi용 수정을 얹은 것: critique, document, doctor, generate, hooks, init, live, live-setup, new-work, new-work-comp, new-work-world, polish, `degraded/` 5개. 기존 축약본에 원본의 의미 변경만 옮긴 것: `SKILL.md`와 나머지 변경된 reference. pi용 수정: 실행 명령은 `sh "<skill-base-dir>/scripts/impeccable"`, 질문은 `ask_user`, 전용 에이전트 대신 `reference/degraded/`를 직접 따름, 다른 하네스 전용 대기·브라우저 안내를 pi 방식으로 교체, 버전 고정(`update` 실행 안 함), 한국어 줄바꿈 규칙 유지. 뺀 것: 외부 서비스 권유 문구(`FOUNDATIONS_CONNECT`).
