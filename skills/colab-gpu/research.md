# colab-gpu 리서치

csearch 시맨틱 검색과 Jev Colab 판정에 쓰는 Colab L4 GPU를 사용자 확인 뒤 켜는 스킬이다. 확인과 기동은 xiegent `colab-status` 확장(`extensions/xiegent-ux/colab-status/index.ts`)이 맡고, agy는 `colab_gpu_*` MCP 도구를 쓴다(parity `skill-colab-gpu`).

2026-12-08: Colab 런타임 하나에는 `colab ssh` 연결이 하나만 붙는다. 앞선 연결이 깨끗이 닫히지 않으면 새 터널마다 `Already-active SSH session (HTTP 429)`로 끝난다. `colab ssh --help`는 `--force`를 "Use when a dead client causes HTTP 429 on reconnect"로 설명하므로, csearch `up`·재연결이 429에서 `--force`로 한 번 다시 시도하게 했다. 그래서 막힘 상태에서도 켜기 버튼과 확인 대화상자를 보인다. 이 파일과 `usage.md`는 스킬 순서 가드(`extensions/xiegent-task/pre-guards.ts`)가 SKILL.md를 고치기 전에 요구해 같은 날 더했다.
