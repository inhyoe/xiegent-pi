# 기여

이 저장소는 pi에 붙이는 확장입니다. 사용자 설치는 [README](README.md)의 한 줄 명령을 따릅니다. 여기서 개발할 때는 아래를 씁니다.

## 환경

- Node.js 22.19 이상(Pi SDK 하한). CI의 테스트·타입 검사는 Node 24입니다.
- npm. 잠금 파일은 루트의 `package-lock.json`입니다.
- git

```bash
npm ci --legacy-peer-deps --ignore-scripts
```

CI와 같은 명령입니다. `@earendil-works/pi-tui`와 `typebox`는 pi가 실행할 때 주는 peer dependency이고, 이 잠금 파일에서는 `@earendil-works/pi-coding-agent`의 의존성으로 설치됩니다.

## 검사

| 명령 | CI |
|---|---|
| `npm test` | 필수. CI는 같은 시험을 3조각, `--test-concurrency=4`로 돌립니다 |
| `npm run typecheck` | 필수 (`tsc --noEmit`) |
| `npm run lint` | 필수 (oxlint). 끈 규칙과 이유는 `.oxlintrc.json`에 있습니다 |
| `npm run deadcode` | 필수 (knip). 아무도 쓰지 않는 파일, export, 의존성을 찾습니다. 자기 파일 안에서만 쓰는 export는 세지 않습니다 |
| `npm run public:check` | 필수. CI는 `--ci`(작업 트리만)입니다. 로컬은 아직 올리지 않은 커밋도 봅니다 |
| `bash scripts/install-smoke.sh` | 필수(install 워크플로). Linux, macOS, Windows에서 가짜 `pi`로 설치를 두 번 돌리고, Windows에서는 `scripts/get.ps1`도 한 번 돌립니다 |

워크플로 파일을 고치면 CI가 [actionlint 1.7.10](.github/workflows/lint-workflows.yml)으로 `.github/workflows`를 검사합니다.

## 고칠 때

- 토큰, 키, 개인 경로를 넣지 않습니다. 올리기 전에 `npm run public:check`를 돌립니다.
- 이 저장소의 라이선스는 Apache-2.0입니다. [NOTICE.md](NOTICE.md)의 SUL-1.0 부분(oh-my-openagent에서 온 설계와 프롬프트)은 SUL-1.0 그대로 둡니다. Apache-2.0으로 바꾸지 않습니다.
- 끌어온 스킬은 원격 브랜치가 아니라 커밋 SHA에 고정하고, 출처와 라이선스를 스킬 폴더와 NOTICE.md에 적습니다.
- PR 본문은 `.github/pull_request_template.md`와 `skills/pr`의 칸(Summary, Evidence, Merge Danger)을 따릅니다.

버그와 기능 제안은 이슈 템플릿을 씁니다. 취약점은 공개 이슈가 아니라 [보안 정책](SECURITY.md)대로 비공개 보고합니다.
