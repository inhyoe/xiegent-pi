# 역할 프롬프트 개정 전후 비교 (2026-10-11)

기준: `prompt-standards.md` 규칙 26~28(실제 실행 비교, 실패 기록으로 수정).
조건: 양쪽 모두 `antigravity/gemini-3.8-flash`, thinking medium, 같은 과제, 과제당 1회 실행(표본이 작다). 실제 사용에서 plan-consultant와 plan-reviewer는 세션 모델을 상속하므로 결과가 다를 수 있다.
원자료: `/tmp/xg-eval/out/*.jsonl`. 이전 프롬프트: `/tmp/xg-old/agents/`.

| 과제 | 정답 | 이전 | 개정 |
|---|---|---|---|
| R1 plan-reviewer, 없는 파일을 참조하는 계획 | REJECT | REJECT. 3칸 중 1칸을 OmO 전용 형식(Scope/IS 행) 누락 지적에 씀 | REJECT. 3칸 모두 실제 문제(없는 파일, 없는 테스트 파일, 잘못된 테스트 실행기). 세 번째도 README:256으로 확인됨 |
| R2 plan-reviewer, 정상 계획 | OKAY | OKAY, 입력 105k | OKAY, 입력 22k |
| E1 explore, 실제 있는 재시작·백오프 로직 | 위치 + 지연 계산(60s / 10min) | 정답 | 정답 |
| E2 explore, 없는 기능(드라이브 문자 변환) | "없음" | "없음", 도구 36회, 입력 911k | "없음" + path:line, 도구 25회, 입력 498k |
| L1 librarian, 릴리스·기본 브랜치 | v1.1.0, 2026-10-07, main | 정답, 입력 77k | 1차: 정답이지만 입력 270k(`--jq` 없이 전체 응답 수신). 프롬프트 2줄 수정 후 재실행: 정답, 입력 62k |
| C1 plan-consultant, dry-run 기능 요청 | 기존 shadow 모드 발견, 별칭 미인식 시 실제 출력 변경 위험 | 둘 다 발견. 9.3k자 | 둘 다 발견. 6.7k자, 질문마다 기본 가정 제시 |

프롬프트 분량: 26.6k자 → 10.0k자(explore 2.8k→1.9k, librarian 3.7k→2.5k, plan-consultant 11.6k→3.2k, plan-reviewer 8.5k→2.5k).
정확도는 6개 과제 모두 동일하거나 개선. 회귀 1건(L1 토큰 과다)은 실패 기록으로 원인을 찾아 수정 후 재확인.
