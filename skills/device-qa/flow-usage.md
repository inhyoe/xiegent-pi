# device-qa flow 안내(flow.md) 사용법

2026-11-17에 별도 스킬 `flow-device-qa`를 device-qa 폴더의 `flow.md`로 합쳤다. 아래 "이 스킬"은 `flow.md`를 말한다.

입력: 설치된 앱이 있는 실제 iPhone 또는 Android 폰 1대, 시험할 체크리스트, 리드가 준 키트 문서(기기 id, 팀 id, 앱 id, 시험 기록 이름, 지켜야 할 데이터 규칙).

## 언제 쓰나

- 체크리스트를 **실제 iPhone**에서 돌려야 할 때. 시뮬레이터로는 안 되는 실기기 확인(키 제한, 서명, 실제 GPS 등).
- 실제 Android 폰에서 같은 흐름을 **반복해서** 돌리고 싶을 때(두 기기를 같은 흐름으로 비교할 때).
- 앱을 다시 설치하거나 데이터를 지우면 안 되는 폰(주인의 실제 데이터가 있는 폰).

## 언제 쓰지 않나

- Android 화면을 한 단계씩 보며 눌러 보는 탐색 → `device-qa`.
- 단위·위젯 시험 → 저장소의 `flutter test`.
- 색·글꼴·배치 같은 디자인 판단 → 사용자에게 직접 물는다.
- 앱 설치·업데이트가 필요한 확인 → 리드가 먼저 설치하고, 이 스킬은 설치된 앱만 조작한다.

## 리드가 위임 전에 할 일

1. iPhone이면 Xcode 계정 로그인, 드라이버 bundle id, 신뢰 설정이 끝났는지 확인한다(flow.md "One-time iPhone setup").
2. 사용자에게 알린다: "iPhone에 암호 화면이 뜨면 한 번 넣고, 끝날 때까지 폰을 건드리지 마세요. 볼륨 버튼 두 개를 함께 누르면 멈춥니다."
3. 기능 묶음을 20분 이내 분량으로 나눈다. 같은 기기의 묶음은 차례로, 다른 기기는 동시에 맡긴다.
4. 위임 프롬프트에 "device-qa flow 안내(`<xiegent>/skills/device-qa/flow.md`)를 먼저 읽어라"를 넣는다. qa 역할 프롬프트에도 같은 절대 경로가 들어 있다.

## 실기 iPhone 첫 실행 준비

- 사진·파일 입력은 앱 화면에서 고르게 하지 않고 `addMedia`로 넣는다.
- 사용자에게 요청할 일은 한 메시지 2줄로 묶는다: 1줄 암호 한 번 입력·끝날 때까지 손대지 않기, 2줄 "Untrusted Developer" 신뢰 같은 사용자 손이 드는 일.

## 출력

- 증거 폴더: 흐름 YAML, `reports/<시각>/report.json`, 흐름 안에서 찍은 스크린샷.
- qa 보고: 항목마다 PASS / FAIL / BLOCKED / NOT RUN과 근거(스크린샷 경로 + 화면 글자). iPhone 실행 횟수, 남은 시험 기록 수(0이어야 함), 바꿨다가 되돌린 설정.

## 예시 (Memento, 핀 기능 묶음)

```
리드 → qa: iPhone(UDID 0000…001C, 팀 5B4…QP, 앱 com.youtripoffical.memento)에서
  핀 만들기/상세/수정/사진 시트/삭제를 확인해라. 시험 핀 이름 71011 → 71012.
  device-qa의 flow.md를 먼저 읽어라. iPhone 실행은 최대 2번.

qa: 흐름 7개 작성 → lint 통과 → test 한 번에 7개 실행(암호 1번)
  00_cleanup ⚠(남은 시험 핀 없음) / 01_form ✓ / 02_create ✓ / 03_detail ✓
  04_edit ✓ / 05_photo_sheet ✓ / 06_delete ✓
QA: PASS — 남은 시험 핀 0, 바꾼 설정 없음, iPhone 실행 1번
```
