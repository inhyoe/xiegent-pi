---
name: worklog
description: Use when the user asks what was done in the current repository on a day or over a period — today, yesterday, this week, last week, N days ago, or a named date. Reads the project's worklog entries in memory and fills days without entries from session history. Do not use for other repositories, and do not use it to write entries.
---

# Worklog

현재 저장소에서 한 일을 날짜별로 답한다. 기록은 기억 저장소의 이 저장소 칸 `worklog/<YYYY-MM>.md`에 달별로 있다.

## 절차

1. 기간을 로컬 날짜로 정한다. 오늘은 시스템 시계의 날짜(`date +%Y-%m-%d`)다. 어제 = 오늘 − 1일, 이번 주 = 이번 주 월요일~오늘, 저번 주 = 지난주 월요일~일요일, 그 밖에 `N일 전`이나 직접 말한 날짜를 쓴다. 기간을 말하지 않으면 오늘이다.
2. 기간이 걸친 달마다 `memory` 도구로 읽는다: `action: read`, `scope: project`, `target: worklog/<YYYY-MM>.md`. `(no entries)`이면 그 달에는 항목이 없다.
3. 항목 제목(`## YYYY-MM-DD HH:MM (…)`)의 날짜가 기간 안에 있는 항목만 고른다.
4. 기간 안의 날짜 중 항목이 없는 날은 `session_search`(`scope: project`, `date: <그날 YYYY-MM-DD>`, `query`는 빈 문자열, `limit: 20`)로 그날 세션의 첫 요청을 가져와 보충하고, 그 줄 끝에 `(세션 기록에서 보충, 추정)`을 붙인다. 그래도 없으면 그 날은 빼고, 답 끝에 `기록 없는 날: …` 한 줄로 모은다.
5. 답은 날짜별 제목 아래 항목마다 한 줄 `요청 → 결과(PR #n)`로 쓴다. 남은 일은 마지막에 모아 한 줄로 쓴다. 다른 저장소의 일은 넣지 않는다. 글머리표 없이 한 문단으로 쓰인 항목은 그 문단을 한 줄로 줄여 쓴다.

## 항목 고치기

사용자가 항목을 고쳐 달라고 하면 `memory` 도구 `action: replace`, `scope: project`, `target: worklog/<YYYY-MM>.md`로 고친다(`old`는 파일에 정확히 한 번 있어야 한다).
