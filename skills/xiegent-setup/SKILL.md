---
name: xiegent-setup
description: Installs xiegent on a new machine, diagnoses and repairs an existing install, and guides first use. Not for setting project conventions, and not for building features.
---

# xiegent 설치 도우미

새 컴퓨터에 xiegent를 설치하거나, 지금 기계의 설치 상태를 진단·수리하고 처음 써 보게 한다.

## 시작 전 전제: 진단부터 한다

이 스킬이 보인다는 것은 이미 저장소를 받아 pi 패키지(재사용 묶음 등록)까지 된 상태일 수 있다. 그래서 설치부터 하지 말고 **지금 상태 진단부터** 한다.

아래 흐름에서 `REPO`는 이 저장소의 위치다(보통 `~/xiegent-pi`). `check.mjs` 결과를 보고 **이미 된 단계는 건너뛴다**. 두 번째 기계에 처음부터 설치할 때만 전 단계를 순서대로 한다.

## 질문 흐름은 `/xiegent-setup`이 맡는다

설정 질문은 이 본문이 아니라 pi 명령 `/xiegent-setup`이 순서대로 한다. 사용자가 대화형 pi에 `/skill:xiegent-setup`을 입력해도 같은 명령으로 넘어간다.

1. 진단: 아래 1절의 check.mjs 결과를 보여 준다.
2. 개인 저장소: `~/.xiegent/memory`가 없을 때만 `비공개 저장소가 있나요?`라고 묻는다. 동의하면 GitHub `계정/저장소`만 받아 사용자의 gh 로그인으로 받아 온다. 토큰은 묻지 않는다.
3. 모델 추천: `/login`(Codex는 `/login openai-codex`)을 안내한 뒤 역할별 모델 추천 표를 보여 주고 저장할지 묻는다. 승인한 차이만 `~/.pi/agent/role-model-table.json`에 저장된다.
4. 부가 스킬: `부가 스킬을 설치할까요?` 체크리스트를 한 번 연다. 스킬 7개와 텔레그램 묶음이 들어 있고, `impeccable`은 외부 엔진 다운로드와 사용 핑을 먼저 안내한다.

이 본문이 모델에게 직접 오면(확장이 보낸 `/skill:xiegent-setup`, 자식 세션) 질문은 `/xiegent-setup`의 몫이다. 사용자에게 `/xiegent-setup` 실행을 안내하고 1절 진단만 한다.

## 1. 사전 검사

[에이전트가 실행] 다음 명령으로 설치 상태를 기계적으로 판정한다.

```bash
node REPO/skills/xiegent-setup/check.mjs --json
```

- 항목마다 `PASS`(통과) / `WARN`(경고, 넘어가도 됨) / `FAIL`(실패, 고쳐야 함)이 나온다.
- **종료 코드**(성공은 0, 실패는 0이 아닌 수라는 약속된 숫자)가 `1`이면 FAIL이 하나라도 있다는 뜻이다. **FAIL 항목의 `fix`(고치는 법)를 먼저 순서대로 해결**하고, WARN은 설치를 막지 않으니 뒤로 미룬다.
- FAIL이 없을 때만 다음 단계로 간다.

## 2. pi 설치 확인

- [에이전트가 실행] pi 실행 파일(명령 입력 창에서 부르는 본체)이 있는지 확인한다. `PI` 환경변수(바깥에서 값을 넘기는 설정)가 있으면 그 값을 우선 보고, 없으면 `pi`, 그래도 없으면 `pi-bolt`도 확인한다.
- [사용자가 직접] pi가 없으면 설치 전에는 다음 단계로 넘어가지 않는다. pi 공식 안내대로 pi를 설치하고 이 스킬로 돌아온다. Pi-Bolt 사용자는 `PI=pi-bolt`로 지정한다.

## 3. 설치

[에이전트가 실행, 사용자 확인 후] 두 번째 기계처럼 처음부터 설치할 때의 명령이다.

```bash
gh repo clone inhyoe/xiegent-pi ~/xiegent-pi && ~/xiegent-pi/install.sh
```

`install.sh`가 하는 일은 다섯 가지다.

1. 설정 파일 4개를 `~/.pi/agent`에 심볼릭 링크(바로가기)로 연결한다: `xiegent-task.json`, `APPEND_SYSTEM.md`, `xiegent-memory.json`, `xiegent-clarify.json`.
2. `models.json`이 없을 때만 예시(`config/models.example.json`)에서 복사한다. 있으면 건드리지 않는다.
3. `scripts/public-defaults-apply.mjs`로 공개 기본값을 적용한다. 홈에 `CLAUDE.md`가 없을 때만 복사하고, `mcp.json`에 `context-mode` 서버 키가 없을 때만 추가한다. `settings.json`에서는 없는 `defaultThinkingLevel`과 `compaction.thresholdPercent`만 채운다.
4. 이 저장소를 pi 패키지로 등록한다.
5. `config/packages.json`을 읽어 표준 도구 패키지를 설치하고 `context-mode` 옵션 항목을 `settings.json`에 정렬하며 `pi` 버전이 `minPiVersion`보다 낮으면 경고를 출력한다.

재실행해도 안전하다. 이미 있던 파일은 지우지 않고 `<이름>.bak.<시각>`으로 백업한다.

`gh`가 없어도 설치 자체는 되지만, 위 복제 명령에는 필요하므로 없으면 check.mjs가 WARN을 낸다.

## 4. 로그인

[사용자가 직접] pi 안에서 `/login`을 쳐서 로그인한다. 에이전트가 대신할 수 없다. ChatGPT 구독(Codex)은 `/login openai-codex`다.

`config/xiegent-task.json`의 역할 모델이 실제로 쓰는 공급자(모델을 빌려 주는 곳)는 다음 두 곳이다: `anthropic`, `commandcode`. `anthropic`은 planner·backend·reviewer·debugger·security-reviewer·frontend·designer와 대체 모델(Sonnet 5.5·Opus 5.5)에, `commandcode`는 explore·librarian·devops·qa의 DeepSeek, 기억 반성·정리, Jev 분류에 쓴다. 공급자별 준비는 README의 '설치' 절 표에 있다.

역할 표(`config/role-model-table.json`)의 후보에는 공식 `openai-codex`의 GPT 3개도 들어 있다.

로그인하지 않은 공급자가 있어도 설치는 된다. 로그인한 뒤 `/xiegent-setup`의 3단계(또는 `/xiegent-recommend-models`)가 로그인한 모델 중에서 역할별 모델을 추천한다. 그 전에 로그인하지 않은 공급자의 모델이 실패하면 `fallback`(본 모델이 실패할 때 넘기는 예비 모델)이 맡는다. 사용량 초과(429)나 모델 없음(404)이 나면 다음 예비 모델로 바로 넘어간다.

손으로 바꿀 때는 차이만 사용자 파일에 둔다. 모델 후보는 `~/.pi/agent/role-model-table.json`, 역할 설정은 `~/.pi/agent/xiegent-task.json`이다(`agents.<역할>`은 통째로 대체된다. 예: 역할의 `model`을 빈 문자열로 비우면 **부모 세션의 모델과 thinking(모델이 생각하는 깊이)을 그대로 물려받는다**). 배포 파일 `config/*.json`은 그대로 둔다. 설치가 `~/.pi/agent/xiegent-task.json`을 배포 파일의 링크로 걸기 때문에, 링크를 따라 쓰면 저장소가 더러워져 `get.sh` 업데이트가 '커밋하지 않은 변경'으로 멈춘다. 그 파일이 링크이면 링크만 지우고(`rm ~/.pi/agent/xiegent-task.json`, 대상은 남는다) 바꿀 키만 담은 일반 파일을 새로 만든 뒤 고친다.

## 5. 개인 설정

[에이전트가 확인, 모델 선택은 사용자가 결정]

- `~/.pi/agent/models.json`: 설치 때 없던 경우에만 예시에서 만들어진다. 이미 있으면 유지되므로, 예시(`config/models.example.json`)와 비교해 보고 싶은 것만 고른다. 권한이 `600`(나만 읽고 고칠 수 있는 상태)이 아니면 check.mjs가 WARN을 낸다.
- 개인 저장소(기억과 개인 설정): 위 질문 흐름의 2단계가 받는다. 설치 명령에 `XIEGENT_PRIVATE_REPO=<계정>/<저장소>`를 붙이는 수동 경로도 호환용으로 남아 있다.
- 역할별 모델: 질문 흐름의 3단계가 정한다. 로그인을 바꾼 뒤에는 `/xiegent-recommend-models`로 표를 다시 보고 저장한다. 손으로 바꾸는 법은 4절의 사용자 차이 파일이다.
- [사용자가 직접] 설정 파일을 고친 뒤에는 pi에서 `/reload`(바뀐 설정을 다시 읽는 명령)를 실행해야 적용된다.

## 6. 설치 후 검증

1. [에이전트가 실행] check.mjs를 다시 실행해 **전부 PASS**인지 확인한다.
2. [사용자가 직접] pi에서 `/reload`를 실행한다.
3. [사용자가 직접] 시험 3개를 순서대로 한다.
   ① `/memory`를 쳐서 기억 출력이 나오는지 확인한다.
   ② 짧은 위임 요청 하나(예: "이 저장소 구조를 한 문단으로 요약해 줘")로 역할 호출이 도는지 확인한다.
   ③ `/clarify`를 한 번 실행해 명확화 질문이 뜨는지 확인한다.

## 7. 첫 사용 안내

핵심 명령이다.

| 명령 | 하는 일 |
|---|---|
| `/skill:dev-team <요청>` | 계획부터 리뷰·커밋·push까지 팀 절차로 진행한다 |
| `/remember <내용>` | 기억에 한 줄 저장한다 |
| `/memory` | 저장된 기억을 보여 준다 |
| `/reflect` | 지금까지의 대화를 돌아보고 기억을 정리한다 |
| `/clarify` | 요청이 모호할 때 구체화 질문을 한다 |
| `/xiegent-setup` | 진단 → 개인 저장소 → 모델 추천 → 부가 스킬 순서로 질문한다 |
| `/xiegent-recommend-models` | 로그인에 맞춘 역할별 모델 추천 표를 보여 주고 승인한 차이만 저장한다 |
| `/xiegent-sync` | `config/packages.json` 기준으로 누락·핀 불일치 패키지 설치 및 `context-mode` 옵션 정렬(`--check` 진단, `--export` 후보 추출) |

- 멀티 PC 환경 동기화(`config/packages.json`): `minPiVersion`과 표준 UI·도구 패키지 목록이 선언되어 있으며, 세션 시작 시 드리프트가 있으면 한 줄 알림으로 `/xiegent-sync`를 안내한다. `../../pi-telegram`·`../../xiegent` 같은 기계별 로컬 경로 패키지는 삭제하지 않고 그대로 보존한다.

역할은 `task` 도구로 부른다.

| 역할 | 맡는 일 |
|---|---|
| `designer` | 설계 |
| `frontend` | 화면·페이지 제작 |
| `backend` | 코딩 |
| `reviewer` | 리뷰 |
| `devops` | 커밋·PR |
| `qa` | 시험·확인 |
| `explore`, `librarian` | 조사 |

- 업데이트: `git -C ~/xiegent-pi pull`을 실행한 뒤 pi에서 `/reload`를 한다.
- 제거법: pi에서 패키지 등록을 해제하고, `~/.pi/agent`의 링크 4개(3절 목록)를 삭제한다. `.bak.<시각>` 백업이 있으면 필요할 때 복원한다. `~/.xiegent`는 지금까지 쌓인 기억이므로 지울지 따로 판단한다.

## 8. 문제 해결

| 증상 | 고치는 법 |
|---|---|
| 도구가 두 번 로드된다는 경고 | `~/.pi/agent/extensions/`나 `~/.pi/agent/skills/`에 같은 이름의 사본이 있다. 사본을 지우고 이 저장소의 것 하나만 남긴다 |
| 모델 없음(404) 오류 | `/xiegent-recommend-models`로 로그인한 모델을 고르거나, 4절의 사용자 차이 파일에서 해당 역할의 `model`을 바꾸거나, `fallback` 예비 모델에 맡긴다 |
| 기억 저장소가 잠겼다는 오류 | 잠금(다른 쓰기와 겹치지 않게 거는 자물쇠)은 자동으로 풀리지 않는다. 오류 메시지가 알려 주는 `rm` 명령으로 주인 없는 잠금만 지운다 |
| 명확화 주입을 끄고 싶다 | `XIEGENT_CLARIFY=off`로 둔다 |
| `models.json` 경고 | 남이 읽지 못하게 권한을 `600`으로 둔다 |
