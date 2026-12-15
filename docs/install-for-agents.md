# AI 에이전트용 xiegent-pi 설치 절차

이 문서는 사용자가 "이 주소를 보고 xiegent-pi를 설치해 줘"라고 맡겼을 때 에이전트가 따라 하는 절차입니다. 순서대로 진행합니다.

## 규칙

- 비밀 값(토큰, API 키, 비밀번호, `~/.pi/agent/auth.json`, `~/.xiegent/secrets/` 안의 파일)은 읽어서 출력하거나 대화에 붙이지 않습니다. 설치에 필요 없습니다.
- 구독 로그인은 사용자가 pi에서 `/login`으로 직접 합니다. 에이전트가 대신 로그인하거나 사용자의 계정 정보를 묻지 않습니다.
- 설치 폴더나 `~/.pi/agent`의 기존 파일을 지우거나 덮지 않는 것이 정상입니다. 막히면 지우지 말고 사용자에게 알립니다.
- 같은 설치 명령을 다시 실행하면 업데이트가 됩니다. 업데이트도 이 절차를 따릅니다.

## 1. 준비물 확인

```bash
git --version
node --version
pi --version        # Pi-Bolt를 쓰면: pi-bolt --version
```

- git, Node.js 22.19.0 이상, 공식 `pi`가 모두 있어야 합니다. 없는 것은 사용자에게 설치를 부탁하고, 설치되면 이어갑니다. Pi-Bolt만 쓰는 사용자는 `pi-bolt`가 있으면 됩니다(3단계의 `PI=pi-bolt`).
- Windows는 Git for Windows(Git Bash 포함)도 필요합니다.

## 2. 사용자에게 물을 것

1. 개인 저장소(비공개 저장소)는 설치 뒤 `/xiegent-setup`이 묻습니다. 사용자가 설치 때 바로 받겠다고 먼저 말하면(호환용 수동 경로) `계정/저장소` 또는 URL을 받아 설치 명령에 `XIEGENT_PRIVATE_REPO=<값>`으로 붙입니다. 기억과 개인 설정이 함께 옵니다. `~/.xiegent/memory`가 이미 있으면 건드리지 않습니다. 없다고 하면 붙이지 않습니다.
2. 설치 폴더를 바꾸고 싶은지. 보통은 기본값 `~/xiegent-pi`를 씁니다. 바꾸려면 `XIEGENT_DIR=<폴더>`를 붙입니다.

## 3. 설치 명령

macOS·Linux(터미널):

```bash
curl -fsSL https://raw.githubusercontent.com/inhyoe/xiegent-pi/main/scripts/get.sh | bash
```

Windows(PowerShell):

```powershell
irm https://raw.githubusercontent.com/inhyoe/xiegent-pi/main/scripts/get.ps1 | iex
```

환경변수는 macOS·Linux에서 `bash` 앞에 붙이고(`curl -fsSL <주소> | XIEGENT_PRIVATE_REPO=계정/저장소 bash`), Windows에서는 `$env:XIEGENT_PRIVATE_REPO = '계정/저장소'`를 먼저 실행한 뒤 위 줄을 실행합니다.

기본 실행 파일은 공식 `pi`입니다. `pi`가 없으면 Pi-Bolt가 있어도 설치하지 않고 멈춥니다. Pi-Bolt를 쓰려면 사용자에게 확인한 뒤 `PI=pi-bolt`를 붙입니다.

## 4. 설치 확인

설치 출력에 나온 저장소 폴더(기본 `~/xiegent-pi`, 변경했다면 `XIEGENT_DIR`)로 이동한 뒤, 같은 셸에서 실행합니다. 두 명령은 PowerShell에서도 같습니다.

```text
git log -1 --oneline
node ./skills/xiegent-setup/check.mjs --json
```

Windows에서 `HOME`과 `USERPROFILE`이 다르고 `PI_CODING_AGENT_DIR`를 따로 쓰지 않았다면, 진단에만 `PI_CODING_AGENT_DIR`를 설치 출력의 에이전트 폴더(기본 `%USERPROFILE%\.pi\agent`)로 지정합니다.

- 설치 명령의 마지막 출력에 `done. Log in to the providers in pi with /login, then run /reload.`와 `설치가 끝났습니다.`가 있어야 합니다.
- 첫 명령은 설치된 커밋의 해시와 제목 한 줄을 보여 줍니다.
- 둘째 명령은 JSON 배열을 출력합니다. 정상이라면 종료 코드 0이고 `"status": "fail"` 항목이 없습니다. `"warn"`은 설치를 막지 않습니다. `"fail"`이 있으면 그 항목의 `fix`를 확인합니다.

## 5. 실패별 대처

| 증상 | 대처 |
|---|---|
| `git이 없습니다` / `node가 없습니다` / `Node.js 22.19.0 이상이 필요합니다` / `pi가 없습니다` | 안내된 주소로 설치한 뒤 같은 명령을 다시 실행합니다. Pi-Bolt만 쓰는 사용자라면 `PI=pi-bolt`를 붙여 다시 실행합니다. |
| `다른 원격의 저장소입니다` | 설치 폴더에 다른 저장소가 있습니다. 지우지 말고 사용자에게 알린 뒤 `XIEGENT_DIR=<다른 폴더>`로 실행합니다. |
| `git 저장소가 아닙니다` | 같은 이름의 폴더가 이미 있습니다. 사용자 파일이므로 지우지 않습니다. 옮기도록 안내하거나 `XIEGENT_DIR`로 다른 폴더를 씁니다. |
| `커밋하지 않은 변경이 있습니다` | 사용자가 설치 폴더를 고쳐 둔 것입니다. 커밋하거나 되돌릴지 사용자에게 묻고, 그 뒤 다시 실행합니다. 임의로 되돌리지 않습니다. |
| `fast-forward가 되지 않습니다` | 로컬 커밋이나 원격 변경과 충돌하는 파일이 있는지 확인합니다. 사용자에게 알리고 직접 정리하게 합니다. |
| `저장소를 받지 못했습니다` / `내려받지 못했습니다` | 네트워크, 프록시, GitHub 접근을 확인하고 다시 실행합니다. |
| `could not create a symlink` (Windows) | 설정 > 시스템 > 개발자용에서 개발자 모드를 켜거나 관리자 권한으로 PowerShell을 다시 열어 같은 명령을 실행합니다. |
| `Git for Windows가 필요합니다` (Windows) | https://git-scm.com/download/win 에서 설치한 뒤 PowerShell을 새로 열고 다시 실행합니다. |
| 개인 저장소를 받지 못함 | 사용자의 GitHub 로그인(`gh auth login`)과 저장소 권한을 확인하게 합니다. 토큰을 대신 입력받지 않습니다. 개인 저장소 없이 먼저 설치하고 나중에 `/xiegent-setup`의 개인 저장소 질문으로 받아도 됩니다. |
| 위 어느 것도 아님 | 오류 문구 전체(비밀 값은 `***`로 가려서)를 사용자에게 보여 주고 멈춥니다. |

## 6. 마무리 안내

설치 후 사용자에게 다음을 전합니다. 로그인과 설정 질문은 사용자가 직접 합니다.

1. pi(`PI=pi-bolt`로 설치했다면 pi-bolt)를 열고 `/login`으로 가진 구독에 로그인합니다. ChatGPT 구독(Codex)은 `/login openai-codex`입니다. 일부 구독만 있어도 설치는 됩니다.
2. pi를 다시 시작하거나 `/reload`를 실행합니다.
3. `/xiegent-setup`을 실행합니다(`/skill:xiegent-setup`을 입력해도 같은 흐름입니다). 진단 → 개인 저장소 질문(`~/.xiegent/memory`가 없을 때만) → 로그인 안내와 역할별 모델 추천·저장 확인 → `부가 스킬을 설치할까요?` 체크리스트 순서로 묻습니다. 에이전트는 이 질문에 대신 답하지 않습니다.
4. 로그인을 바꾼 뒤 추천을 다시 보려면 `/xiegent-recommend-models`를 실행합니다. 모델 배치를 손으로 바꿀 때는 `~/.pi/agent/role-model-table.json`에 차이만 둡니다. 설치 폴더의 `config/*.json`은 그대로 둡니다. 고치면 다음 업데이트가 '커밋하지 않은 변경'으로 멈춥니다.
