# 출처

- 원본: https://github.com/mattpocock/skills/tree/688f28b1fffc493a91d0d92f4a41ec1a8a853194/skills/engineering/tdd
- 고정 커밋: `688f28b1fffc493a91d0d92f4a41ec1a8a853194` (2026-12-23)
- 라이선스: MIT, Copyright (c) 2026 Matt Pocock (전문은 저장소 `NOTICE.md`)
- 반입: 2026-11-17. 원문 그대로 복사했고, Codex 전용 메타데이터 `agents/openai.yaml`은 pi가 읽지 않아 뺐다.
- 기존 skills/tdd(출처 기록 없음, 없는 도구 mcp__x__ask_codex를 부름)를 사용자 결정으로 교체했다. 이전 본문은 git 기록에 있다. 본문이 부르는 codebase-design·code-review 스킬은 2026-12-13부터 이 저장소 skills/에 있다. 2026-12-23 tests.md·mocking.md를 SKILL.md에 합쳤다(자식이 읽는 파일 하나로).
- 본문의 "Skill tool로 X를 부른다"는 pi에서 그 스킬의 `SKILL.md`를 read로 읽는 것과 같다.
- 갱신: 2026-12-25, 고정 커밋을 `5863806`에서 `688f28b`로 올림. 가짜 객체가 실제 의존성에 없는 동작을 하지 않게 하는 규칙(mock drift)을 4단계에 넣었다.

## 반입 이유

2026-11-17 사용자 요청("TDD 스킬도 가져오고")으로 들였다. 기존 tdd는 출처 기록이 없었고 이 환경에 없는 도구를 불렀다.
