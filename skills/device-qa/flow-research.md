# flow-device-qa 리서치

목적: 이미 설치된 앱을 **실제 iPhone과 실제 Android 폰**에서 스크립트(Maestro YAML)로 자동 조작해 QA 체크리스트를 돌린다. 앱을 다시 설치하지 않고 앱 데이터도 지우지 않는다. `device-qa`는 Android 화면을 글자로 읽고 한 번씩 누르는 도구이고, iPhone은 다루지 못한다. 이 스킬은 그 빈자리를 맡는다.

## 시도한 길과 결과 (Memento, iPhone 15 Pro Max iOS 27.0.1, Xcode 26.0.1, 2026-10-14~15)

| 길 | 결과 |
|---|---|
| `flutter test integration_test/...` (실기기 iPhone) | 앱이 로고에서 멈춤. "The Dart VM Service was not discovered after 60 seconds". 두 번 재현 |
| `flutter drive --profile` | 같은 증상으로 멈춤 |
| 공식 Maestro 2.11.0 | 실제 iPhone 미지원. `--apple-team-id` 옵션 없음 |
| idb / WDA 직접 / Appium | 설치돼 있지 않음. `idevicescreenshot`는 "Invalid service" |
| iOS 시뮬레이터 | 사용자가 거부(실기기 검증 요구). 다른 프로젝트와 공유 중이라 `simctl install`도 멈춤 |
| **maestro-runner 1.1.28** (devicelab-dev, Apache-2.0) | **동작함.** 실제 iPhone에서 설치된 release 앱을 그대로 조작. 새 핀 → 주변 장소 → 장소 채움 흐름 14.3초 PASS |

## 실제로 막혔던 것과 해결

1. **"No Accounts" / "No profiles for dev.devicelab.agent"**: Xcode에 Apple 계정이 로그인돼 있지 않았다. Xcode > Settings > Accounts에 서명 팀(Team ID) 계정으로 로그인해서 해결했다. 사람이 비밀번호를 넣어야 하므로 리드가 사용자에게 요청한다.
2. **"the agent's bundle id is taken for team ... (a personal team cannot use a wildcard App ID)"**: 기본 드라이버 id `dev.devicelab.agent`는 다른 팀이 이미 등록해서 쓸 수 없었다. 팀이 가진 접두사로 `DEVICELAB_IOS_AGENT_BUNDLE_ID=com.<회사>.qaagent`를 지정해 해결했다. 첫 실행에 드라이버를 빌드·서명하는 데 약 30초 걸린다.
3. **"Untrusted Developer"**: 첫 설치 뒤 폰에서 설정 > 일반 > VPN 및 기기 관리 > 신뢰를 눌러야 할 수 있다.
4. **세션마다 폰 암호 입력**: `test`·`hierarchy`·`screenshot`을 부를 때마다 새 자동화 세션이 열린다. 그때마다 iOS가 "Automation Running"을 띄우고 주인에게 암호를 묻는다. Apple 보안 규칙이라 끄는 설정은 없고, 폰 암호 자체를 끄는 것만 예외다(Apple Pay 카드가 지워지므로 개인 폰에는 권하지 않는다). 첫 qa 실행은 화면을 볼 때마다 `hierarchy`를 따로 불러 사용자가 여러 번 암호를 넣어야 했다. **흐름 파일을 모두 먼저 쓰고 `test` 한 번에 여러 파일을 넘기면** 한 세션에서 순서대로 돈다. 증거는 흐름 안의 `takeScreenshot`으로 남긴다. 이렇게 하면 실행 한 번에 암호 1번으로 줄어든다.
5. **볼륨 버튼 두 개를 함께 길게 누르면** 자동화가 멈추고 실행이 실패한다. 시작 전에 사용자에게 알린다.

## 데이터 안전 (실제 폰)

- 저장소의 Maestro 흐름 `common/launch.yaml`은 `clearState: true`(앱 데이터 삭제)로 시작한다. 에뮬레이터용이므로 실제 폰에서 그대로 돌리면 안 된다. 단계만 베껴 새 흐름을 쓴다.
- Play 스토어로 설치된 앱은 로컬 빌드와 서명이 달라 덮어쓸 수 없다(`INSTALL_FAILED_UPDATE_INCOMPATIBLE`). 삭제 후 설치는 데이터를 지우므로 사용자 승인이 필요하다. 이 스킬은 설치된 앱만 다루고 설치는 하지 않는다.
- 시험 기록은 주인이 쓰지 않을 숫자 이름(예: `71011`)으로 만들고 끝에 지운다. 중간에 끊긴 실행이 남긴 기록은 다음 실행의 첫 흐름이 그 이름만 골라 지운다.
- 유료 크레딧을 쓰는 버튼(예: 주변 장소 조회)은 누르지 않는다.

## 흐름 작성 요령 (확인됨)

- Flutter `Semantics(identifier: 'x')`는 release 빌드에서도 `id: x`로 잡힌다(`tab_today`, `today_add_pin`, `pin_form_place`).
- 정규식 텍스트 매칭: `tapOn: ".*(주변 장소|Nearby Places).*"`.
- 위치 권한 같은 선택적 시스템 대화상자는 `runFlow: when: visible:`로 처리한다. 대화상자가 없으면 경고(⚠)만 남고 다음 단계로 간다.
- `takeScreenshot` 경로는 `.png` 없이 절대 경로로 쓴다.
- LG 한국어 키보드는 영문을 한글로 바꾼다. 입력값은 숫자만 쓴다.
- 결과: `--output <dir>`에 `report.json`(전체 status, summary, flows[].status/commands), `flows/flow-NNN.json`(단계별), `assets/`(실패 스크린샷), `maestro-runner.log`가 생긴다.

## 출처

- maestro-runner: https://github.com/devicelab-dev/maestro-runner (npm `maestro-runner`, `npx -y maestro-runner`), `maestro-runner --help`와 실제 실행 로그(위 결과)로 확인.
- iOS 실기기 UI 자동화의 암호 요구: Appium/WebDriverAgent 이슈와 클라우드 기기 업체 문서(BrowserStack `enablePasscode`)가 같은 제약을 설명한다. 설정으로 끌 수 없다는 점은 2026-10-15 실행에서 재현됐다.
