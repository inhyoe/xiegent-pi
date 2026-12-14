---
name: xiegent-setup
description: Install xiegent, diagnose or repair an installation, and guide first use. Not project conventions or features.
---

# xiegent 설치 도우미
## 시작 전 전제: 진단부터 한다
`REPO`는 이 저장소(보통 `~/xiegent-pi`). 1절부터 진단하고 이미 된 단계는 건너뛴다. 질문은 대화형 `/xiegent-setup`이 맡는다(`/skill:xiegent-setup`도 연결). 이 본문이 모델에게 직접 전달되면 명령 실행을 안내하고 **1절 진단만** 한다.

명령은 진단 결과를 보여준 뒤 다음 순서로 묻는다.
1. `~/.xiegent/memory`가 없을 때만 “비공개 저장소가 있나요?” 동의 시 GitHub 계정/저장소만 받아 기존 gh 로그인으로 복제한다. 토큰을 묻지 않는다.
2. 4절 로그인 후 역할별 추천 표를 제시하고 승인한 차이만 저장한다.
3. “부가 스킬을 설치할까요?” 체크리스트(스킬 9개·텔레그램 묶음)를 한 번 연다. impeccable은 엔진 다운로드와 사용 핑을 먼저 안내한다.

## 1. 사전 검사
에이전트: `node REPO/skills/xiegent-setup/check.mjs --json`. FAIL(종료 1)이 있으면 `fix` 순서대로 해결하기 전 진행하지 않는다. WARN은 후순위다.

## 2. pi 설치 확인
에이전트는 `PI` 지정값, 기본 `pi`, `pi-bolt` 순으로 존재를 확인한다. 없으면 사용자가 공식 안내에 따라 설치한 뒤 재개한다. Pi-Bolt 사용자는 `PI=pi-bolt`를 지정한다.

## 3. 설치
처음 설치할 때만 사용자 확인 후 에이전트가 실행한다(복제에 gh 필요, 없으면 WARN).
```bash
gh repo clone inhyoe/xiegent-pi ~/xiegent-pi && ~/xiegent-pi/install.sh
```
- `install.sh`는 기존 파일을 `<이름>.bak.<시각>`으로 백업하고 `~/.pi/agent`에 xiegent-task.json, APPEND_SYSTEM.md, xiegent-memory.json, xiegent-clarify.json을 링크한다. models.json은 없을 때만 config/models.example.json에서 복사한다.
- `scripts/public-defaults-apply.mjs`는 없는 홈 CLAUDE.md, mcp.json의 context-mode 키, settings.json의 defaultThinkingLevel·compaction.thresholdPercent만 채운다.
- pi에 저장소를 등록하고 config/packages.json의 표준 패키지 설치·context-mode 옵션 정렬·minPiVersion 미달 경고를 처리한다.

## 4. 로그인
사용자가 직접 `/login`을 실행한다(ChatGPT 구독: `/login openai-codex`). 에이전트는 대신 로그인하지 않는다.
`config/xiegent-task.json`이 실제로 쓰는 공급자는 두 곳이다: `anthropic`, `commandcode`. 역할별 준비는 README 설치 표, 공식 Codex 후보는 config/role-model-table.json을 본다. 미로그인 상태로도 설치 가능하다. 실패하면 예비 모델로 대체하며 429·404는 바로 다음 후보로 넘어간다.

## 5. 개인 설정
에이전트가 확인하고 사용자가 선택한다.
- 개인 저장소 수동 지정: 설치 시 `XIEGENT_PRIVATE_REPO=<계정>/<저장소>`. 기존 `~/.pi/agent/models.json`은 예시와 비교하고 권한 600을 확인한다.
- 로그인 변경 시 `/xiegent-recommend-models`로 재추천한다. `~/.pi/agent/role-model-table.json`에는 후보 차이만, xiegent-task.json에는 역할 차이만 둔다. `agents.<역할>`은 통째로 대체하며 빈 model은 부모 모델·thinking을 상속한다.
- 배포본 config/*.json을 고치면 get.sh 갱신이 멈춘다. 사용자 파일이 링크이면 대상에 쓰지 말고 확인 후 링크만 해제하고 변경 키만 담은 일반 파일을 만든다. 설정 변경 뒤 사용자가 `/reload`한다.

## 6. 설치 후 검증
에이전트가 1절을 재실행해 전부 PASS인지 본다. 사용자는 `/reload` 후 `/memory` 출력, 짧은 위임의 역할 호출, `/clarify` 질문을 순서대로 확인한다.

## 7. 첫 사용 안내
- `/skill:dev-team <요청>`은 계획부터 검토·전달까지 진행한다. task 역할: designer 설계, frontend 화면, backend 구현, reviewer 검토, devops 전달, qa 검증, explore·librarian 조사.
- `/remember <내용>` 저장, `/memory` 조회, `/reflect` 대화 회고, `/clarify` 구체화.
- 세션 시작 시 패키지 차이 알림이 뜨면 `/xiegent-sync`로 누락·버전·옵션을 맞춘다(`--check` 진단, `--export` 후보 추출). 기기별 로컬 패키지는 유지한다.
- 갱신: `git -C ~/xiegent-pi pull` 후 `/reload`. 제거: 승인 후 패키지 등록과 3절 링크만 해제하고 필요한 백업을 복원한다. 기억 폴더 `~/.xiegent`는 별도 결정한다.

## 8. 문제 해결
중복 경고는 extensions·skills 사본을 대조해 하나만 활성화한다. 404는 5절 재추천·역할 변경 또는 예비 모델을 쓴다. 기억 잠금은 소유자가 없을 때만 안내된 명령으로 해제한다. 명확화 주입은 `XIEGENT_CLARIFY=off`로 끈다. models.json 경고는 권한 600을 확인한다.
