---
name: colab-gpu
description: "Check or start csearch’s Colab GPU via /colab-gpu; startup requires user confirmation."
---

# Colab GPU 상태 확인 및 기동
pi의 colab-status 확장이 csearch·Jev용 GPU를 관리한다. 모델은 결과만 설명한다. API 키가 담긴 세션 파일을 열거나 직접 `csearch up`·`uv run ... csearch.py up`을 실행하지 않는다.

## 절차
1. 사용자에게 `/colab-gpu`를 안내한다. 한 번 확인해 상태 줄과 알림을 갱신한다. `/colab-gpu status`는 대화상자 없이 조회만 한다.
2. `~/.csearch/colab_session.json`이 없으면 알리고 끝낸다. 켜졌으면 `GPU: A100 켜짐 · 유휴 반납까지 N분`(종류 없으면 `GPU 켜짐`, 다른 세션은 ` + A100(evalgpu)`, CU는 있을 때만), 기동 중이면 PID·로그만 알린다.
3. 꺼짐·막힘은 "GPU 켜기"에서 CU 사용을 안내하고 사용자 동의 후에만 백그라운드에서 한 번 기동한다. `▶ GPU 켜기 (클릭)`도 같은 확인을 연다. 막힘이면 먼저 `GPU 연결 막힘 · colab down 후 up 필요`를 표시한다. 확장은 끊긴 SSH(429)를 `colab ssh --force`로 한 번 정리해 재연결하고 반납된 런타임은 새로 켠다.
4. 실패 시 `GPU 켜기 실패 · 다시 클릭 (로그: <경로>)`의 로그 경로만 전달한다. 자동 재시도 금지.
