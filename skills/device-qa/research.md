# device-qa 리서치

qa 역할과 공용 키트를 나눈 이유, 고른 도구 정리.

1. 역할 분리: 실기기 확인을 리드가 직접 하면 스크린샷·덤프가 리드 컨텍스트를 채운다. reviewer는 bash 허용 목록에 묶여 adb·ssh를 못 쓰고, backend는 effort max 고정이라 단순 확인에 과하다. 그래서 체크리스트 실행+줄마다 근거만 내는 qa를 신설하고, 코드 수정·리뷰·단위 테스트·디자인 판단은 맡기지 않는다.
2. 키트 분리: 조작법은 공용 키트(`skills/device-qa/`)에 두고, 프로젝트별 앱 지도(버튼 문구·경로)는 각 저장소에 둔다. 리드가 위임할 때 키트 경로와 앱 지도 경로를 함께 넘긴다. qa 에이전트 도구에서 edit를 빼 코드를 고칠 수 없게 하고, adb·ssh·python·curl이 필요해 bash 허용 목록은 두지 않는 대신 프롬프트 규칙으로 막는다.
3. 고른 도구: 화면은 `uiautomator dump`로 글자(라벨) 기준 조작한다. `dump`(보기)·`tap <regex>`(누르기)·`wait <regex>`(2초 간격 확인)·`shot`(스크린샷, 축소본 `_s.jpg`로 먼저 봄). 직접 좌표 입력·알림 읽기·비행기 모드·처분 가능 기기 한정 초기화는 adb로 한다. 서로 무관한 영역은 headless 에뮬레이터로 병렬 수행하고, 렌더링은 `-gpu host`, 빌드는 profile·release를 쓴다. 유료 결제는 실기기에서만 확인한다.
4. 두 스킬 관계: device-qa는 Android 화면을 글자로 읽고 한 번씩 누르는 도구이고 iPhone은 다루지 못한다. 그 빈자리가 flow-device-qa다(2026-11-17부터 이 폴더의 `flow.md`). 이미 설치된 앱을 실제 iPhone·실제 Android 폰에서 Maestro YAML 흐름으로 돌리고, 앱 재설치·데이터 삭제 없이 시험 기록만 쓰고 지운다.
5. 덤프 방지 처리: `dump()`는 덤프 전에 `/sdcard/ui.xml`을 먼저 지운다. 덤프 실패("could not get idle state" 등)가 오래된 화면 파일을 남기는 일을 막기 위해서다. 최대 3회 재시도하고, 그래도 실패하면 낡은 화면 대신 에러로 멈춘다. idle state 실패가 뜨면 전역 애니메이션 스케일을 0으로 두라는 안내를 남긴다.

근거: `skills/device-qa/SKILL.md`, `plans/qa-agent.md` 1~55줄(역할 분리 이유·도구 기원), `skills/device-qa/flow-research.md` 앞부분(두 스킬 관계), `skills/device-qa/scripts/ui.py` 35~46줄(덤프 방지 처리).
