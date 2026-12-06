# 역할별 모델과 고른 근거

README의 '역할별 모델' 절에서 옮긴 설명입니다(2026-11-17). 쓰는 데 알 필요는 없고, 왜 이 모델이 이 역할을 맡는지 찾을 때 봅니다. 값의 기준은 `config/xiegent-task.json`입니다. 사양서 1절(2026-12-04)의 역할별 모델 표는 `config/role-model-table.json`에 따로 있고, `docs/role-model-table.md`가 설명합니다. 이 파일의 표와 `config/xiegent-task.json`은 지금 실제 라우팅이고, 그 표는 이 라우팅이 따라갈 목표 배치입니다.

아래 점수는 모델을 고른 근거이며, 열마다 한 기관이 발표한 값입니다(2026-11-12 확인). Vals 열은 모든 모델을 같은 하네스로 재고, AA 열은 모델마다 에이전트와 effort가 다릅니다.

| 모델 | 맡는 역할 | Terminal-Bench 4.0 (Vals) | Coding Agent Index (AA) |
|---|---|---|---|
| Claude Opus 5.5 | 리드·planner·backend·reviewer·debugger (security-reviewer 대체) | 65.2 | 61.7 |
| Claude Fable 5.2 | security-reviewer | 65.2 | — |
| Claude Sonnet 5.5 | frontend·designer (planner·backend·reviewer·debugger·explore·librarian·devops·qa 대체) | 64.1 | 59.3 |
| DeepSeek V4.1 Flash (1017판) | explore·librarian·devops·qa | 31.8 | 46.3 |

- 출처: [Vals Terminal-Bench 4.0](https://www.vals.ai/benchmarks/terminal-bench-4)(Mini-SWE-agent 하네스, 2026-11-09 측정), [Artificial Analysis Coding Agent Index](https://artificialanalysis.ai/agents/coding-agents)(Claude Code·Codex·DeepSeek Harness·Antigravity SDK로 측정, Gemini만 effort High이고 나머지는 Max). 회사 발표값은 하네스가 달라 섞지 않았습니다(예: Opus 5.5 Terminal-Bench 4.0은 Anthropic 발표 66.4, Vals 65.2).
- 지금 매핑(2026-11-29, Xiegent-Pi 분리 스펙(비공개 설계 문서)의 결정 D6): Anthropic과 Command Code DeepSeek만 씁니다. 개인 설정 overlay의 매핑(2026-11-27)과 같습니다. 깊은 추론이 필요한 역할(planner·backend·reviewer·debugger)은 Opus 5.5 xhigh가 맡고 실패하면 Sonnet 5.5로 넘어갑니다. security-reviewer는 Fable 5.2 xhigh, 실패하면 Opus 5.5입니다. UI 구현·디자인(frontend·designer)은 Sonnet 5.5 xhigh이고 대체가 없습니다. 싸고 빠른 대량 작업(explore·librarian·devops·qa)과 기억 반성·정리(`config/xiegent-memory.json`)는 DeepSeek V4.1 Flash Fast가 맡고, 역할은 실패하면 Sonnet 5.5로 넘어갑니다. 모델별 동시 개수·thinking 규칙(`modelRules`)은 비웠습니다.
- 뺀 것: Gemini 3.8 Flash 대체(explore·librarian·devops·qa). live pi 설정에 그 공급자 패키지가 없고, Antigravity 공식 모델 문서는 Gemini 3.8 Flash가 2026-11-30에 빠진다고 적습니다(원문 인용과 주소는 비공개 설계 문서 2.2절). Gemini 4 Neon·Hydrogen·Carbon은 Antigravity Ultra 계정 정지로 2026-11-24에 뺐습니다(#278). 그 전의 배치와 근거는 이 파일의 git 기록(`git log -p -- docs/models.md`)에 있습니다.
- 점수만으로 정하지 않았습니다. security-reviewer는 구현 리뷰와 다른 모델인 Fable 5.2가 봅니다. Mythos 5.2는 Fable 5.2와 같은 모델이지만 Anthropic 인증 프로그램(Cyber Verification Program 등)을 통과한 조직만 쓰므로 공개 설정은 Fable 5.2를 씁니다. Fable 5.2 행의 AA 값은 없습니다. Sonnet 5.5는 위험도 높은 보안 작업에서 Sonnet 5로 내려가므로(Anthropic 발표) 보안 리뷰에 쓰지 않습니다. 쉬운 일은 싼 모델에 맡기고, librarian은 읽기·검색 위주라 점수보다 비용과 1M 문맥을 봤습니다. OpenAI 모델(Sol·Astra)은 사양서 1절의 역할별 모델 표(`config/role-model-table.json`)에 들어 있습니다. 이 파일의 지금 매핑에는 아직 넣지 않았고, 표를 실제 라우팅에 쓰는 일은 사양서 4절 마무리에서 합니다(설명: `docs/role-model-table.md`).
- DeepSeek은 Command Code 크레딧이 떨어져 2026-11-14부터 보류했다가, 구독을 다시 연 뒤 사용자 결정(2026-11-18)으로 되돌렸습니다. 크레딧 소진 오류(400 `You have insufficient credits`)도 사용량 초과로 보아 다음 모델로 바로 넘깁니다(`extensions/xiegent-task/retry.ts`). 2026-11-13에는 DeepSeek이 그 작업의 마지막 대체 모델이라 넘어갈 곳이 없어 작업이 실패했습니다. 지금은 DeepSeek을 쓰는 역할마다 Sonnet 5.5가 다음 대체입니다.
- DeepSeek은 1017판 값입니다. Command Code의 `deepseek-v4.1-flash-fast`가 1017판인지는 확인하지 못했습니다(카탈로그 이름의 "latest"로 추정).
