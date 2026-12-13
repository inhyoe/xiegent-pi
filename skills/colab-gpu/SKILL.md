---
name: colab-gpu
description: Check Colab GPU status for csearch semantic search and start it after explicit user confirmation. Use when the user runs /colab-gpu or asks to check or turn on the Colab GPU.
---

# Colab GPU 상태 확인 및 기동

`csearch` 시맨틱 검색과 Jev Colab 판정에 쓰는 Colab GPU 상태를 확인하고, 사용자 확인 후 기동한다. pi에서는 확인과 기동을 xiegent `colab-status` 확장이 맡는다. 모델은 사용자를 그 명령으로 안내하고 결과를 설명한다.

## 절차

1. 사용자에게 `/colab-gpu`를 입력하라고 안내한다. 이 명령은 GPU 상태를 바로 한 번 확인해 아래쪽 상태 줄의 GPU 표시를 고치고 결과를 알림으로 보여 준다.
   - 세션 파일 `~/.csearch/colab_session.json`이 없으면: 그 사실을 알리고 끝난다.
   - 켜져 있으면: `GPU: A100 켜짐 · 유휴 반납까지 N분`(CU 정보가 있으면 덧붙음). GPU 종류는 세션 파일의 `gpu` 값이고, 없으면 `GPU 켜짐`이다. 다른 세션이 켜져 있으면 `켜짐` 바로 뒤에 ` + A100(evalgpu)`처럼 붙는다.
   - 켜는 중이면: PID와 로그 경로. 다시 켜지 않는다.
   - 막힘이면: `GPU 연결 막힘 · colab down 후 up 필요`를 경고로 보인 뒤, 꺼져 있을 때와 같은 확인 대화상자를 띄운다. `csearch up`은 Colab의 끊긴 SSH 연결(HTTP 429)을 `colab ssh --force`로 한 번 정리하고 다시 연결한다. 런타임이 이미 반납됐으면 새로 켠다.
   - 꺼져 있으면: "GPU 켜기" 확인 대화상자(Colab CU 사용 안내)를 띄우고, 사용자가 예를 고르면 `csearch up`을 백그라운드로 한 번 실행한다. `/colab-gpu status`는 대화상자 없이 상태만 알린다.
2. GPU가 꺼져 있거나 막혔을 때 입력창 바로 아래에 보이는 `▶ GPU 켜기 (클릭)` 버튼을 클릭해도 같은 확인 대화상자가 뜬다.
3. 모델은 `csearch up`이나 `uv run ... csearch.py up`을 직접 실행하지 않는다. CU를 쓰는 결정은 사용자 몫이고, 확장의 확인 대화상자가 그 결정을 받는다. 세션 파일 내용도 읽지 않는다(API 키가 들어 있다).
4. 켜기가 실패하면 자동으로 다시 시도하지 않는다. 그 버튼 자리에 `GPU 켜기 실패 · 다시 클릭 (로그: <경로>)`가 보이므로, 그 로그 경로를 사용자에게 알린다.
