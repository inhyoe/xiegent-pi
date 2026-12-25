# 출처

- 원본: https://github.com/mattpocock/skills/tree/688f28b1fffc493a91d0d92f4a41ec1a8a853194/skills/engineering/diagnosing-bugs
- 고정 커밋: `688f28b1fffc493a91d0d92f4a41ec1a8a853194` (2026-12-23)
- 라이선스: MIT, Copyright (c) 2026 Matt Pocock (전문은 저장소 `NOTICE.md`)
- 반입: 2026-11-17. 원문 그대로 복사했고, Codex 전용 메타데이터 `agents/openai.yaml`은 pi가 읽지 않아 뺐다.
- scripts/hitl-loop.template.sh는 전문을 읽고 검토했다(네트워크·삭제 없음, read로 사람 입력만 받음). pi의 bash 도구는 대화형 입력을 받지 못하므로 사용자 터미널에서 돌리게 한다.
- 본문의 "Skill tool로 X를 부른다"는 pi에서 그 스킬의 `SKILL.md`를 read로 읽는 것과 같다.
- 갱신: 2026-12-25, 고정 커밋을 `5863806`에서 `688f28b`로 올림. 이 폴더의 원본은 그 사이 바뀌지 않았다.

## 반입 이유

2026-11-17 사용자 선택으로 들였다. 원인 모를 실패를 가설보다 재현 루프부터 잡게 해 debugger 역할과 맞는다.
