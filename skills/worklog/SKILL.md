---
name: worklog
description: Summarize this repository’s work by date or period, using project sessions for gaps. Not for adding entries.
---

# Worklog
1. 로컬 날짜(`date +%Y-%m-%d`) 기준으로 요청 기간을 정한다. 기본은 오늘, N일 전은 오늘−N, 이번 주는 월요일부터 오늘, 지난주는 월~일이다.
2. 걸친 달마다 `memory`(`action: read`, `scope: project`, `target: worklog/<YYYY-MM>.md`)에서 `## YYYY-MM-DD HH:MM (…)` 날짜가 범위 안인 항목만 고른다. `(no entries)`는 빈 달이다.
3. 빠진 날짜마다 `session_search`(`scope: project`, 해당 날짜, 빈 query, `limit: 20`)의 첫 요청을 보충하고 `(세션 기록에서 보충, 추정)`을 붙인다. 여전히 비면 끝에 `기록 없는 날: …`로 모은다.
4. 이 저장소만 날짜별로 묶어 항목당 한 줄 `요청 → 결과(PR #n)`로 쓴다. 문단도 한 줄로 줄이고 남은 일은 끝에 한 줄로 모은다.

기존 항목 수정 요청만 같은 범위·대상에 `action: replace`를 쓴다. `old`는 파일에서 정확히 한 번 일치해야 한다.
