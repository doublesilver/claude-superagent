# E2E 실측: GitHub 이슈 → PR 전체 흐름 (이 Mac, 실제 `claude` 턴)

> 실측: 2026-12-10 KST 18:01~18:17, 브랜치 `port/claude`(ab6a829 + 아래 수정 1건, 커밋 안 함), `pnpm build` 산출물 `lib/main.js`.
> 로컬 `claude` 2.1.341(구독 로그인), `gh` 2.95.0, `git` 2.54.0(Apple), Node 26.13.0.
> 결론: 수정 전에는 워커가 커밋과 push까지는 했지만 PR을 열지 못했습니다. 샌드박스 안의 `gh`가 TLS 검증에 실패했기 때문입니다. 수정 후에는 이슈를 올리고 약 1분 뒤 봇 계정이 PR을 열고 이슈에 답했습니다. 사람은 개입하지 않았습니다.

## 배치

| 항목 | 값 |
| --- | --- |
| 테스트 저장소 | `doublesilver/superagent-e2e`(비공개, 실험용). `math.js`(`sub`)와 `node:test` 테스트 1개 |
| 운영자 계정 | `doublesilver`(이슈 작성자, Policy 허용 목록의 유일한 항목) |
| 봇 계정 | `eunseok94lee`. 저장소 협업자 `write` 권한, 초대는 봇 토큰으로 수락 |
| 봇 CLI | `<scratch>/e2e/gh/gh-agent` → `GH_CONFIG_DIR=<scratch>/e2e/gh-agent gh "$@"`. 운영자 `gh`의 토큰을 파이프로 `gh auth login --with-token`에 넘김(keyring 저장). `gh-agent api user --jq .login` = `eunseok94lee` |
| 실행 | `env -i`(PATH·HOME·USER·LOGNAME·SHELL·TMPDIR·LANG만)로 `node lib/main.js --config <scratch>/e2e/gh/config.json` 백그라운드 실행. launchd 아님 |
| 설정 파일 | `stateDir=<scratch>/e2e/gh/state`, `port` 4317, `backend` `cli`, `claudePath` `~/.local/bin/claude`, `models` orchestrator·worker 모두 `sonnet` |
| 관리 API 저장 | `source:github`(저장소·봇 CLI) → `policy`(`github.allowed=[doublesilver]`, 기본 규칙 2개) → `eval`(`mode: auto`) → `executor`(`maxWorkers: 1`, prepare = 006 예시 그대로, 클론 `<scratch>/e2e/gh/repo`). 프롬프트는 기본값(merge CLI 없음 → 사람이 머지) |

`<scratch>`는 이 세션의 임시 폴더 `/private/tmp/claude-501/s/<id>/scratchpad`입니다.

**운영과 다른 점(지시에 따름):** 전용 macOS 사용자 `superagent`가 아니라 운영자 사용자로 돌렸습니다. 그래서 Claude 로그인, 셸 스냅숏(`~/.claude/shell-snapshots`), keychain이 운영자 것입니다. `stateDir`이 `/private/tmp/claude-501` 아래에 있는데, 이 영역은 샌드박스가 공통으로 쓰기를 허용하는 곳입니다(`w5-sandbox-writes.md` 1차 시도 참고). 따라서 이번 실행으로는 **티켓 간 쓰기 격리를 검증할 수 없습니다.** 흐름만 검증했습니다.

## 타임라인 (KST)

| 시각 | 일 |
| --- | --- |
| 18:01:55 | 저장소 생성(`gh repo create --private --add-readme`) |
| 18:02:06 | `math.js`·`math.test.js`·`package.json` push(`95a5890`) |
| 18:03:07 | 1차 기동. `waiting for setup: The GitHub Source names no repository.` |
| 18:03:2x | `source:github` 저장 → `restarting: true` → `claude-superagent ready`. 이어서 policy, eval, executor 저장(`restarting: false`) |
| 18:03:45 | **이슈 #1** "Add add(a, b) to math.js"(본문에 `@eunseok94lee`) |
| 18:04:25 | 다음 poll에서 트리거 수집(이슈 후 40초). 결정 `accept`/`explicit`/`explicitRouted`, 티켓 생성. 봇이 확인 답글("On it: …") |
| 18:04:26 | 워커 배정 시작. 브랜치 `agent/add-math-function-f3099a1c5dff`, worktree `<state>/work/…` |
| 18:04:44 | 워커 커밋 `8eb67a2`(작성자 `eunseok94lee <297804767+…@users.noreply.github.com>`), `git push` 성공 |
| 18:05:00 | **실패 1:** PR을 열지 못함. 봇이 이슈에 "GitHub CLI fails certificate checks here… open it from this branch" 답글. 티켓 stage `person` |
| 18:06~18:11 | 원인 실측, 수정, 회귀 테스트, `pnpm build`, SIGTERM 종료 |
| 18:12:09 | 2차 기동(수정본), `ready` |
| 18:12:13 | 이슈 #1에 운영자 후속 댓글: "certificate problem … is fixed now. Please open the PR" |
| 18:13:08 | 봇 확인 답글. 같은 티켓, 같은 워커 세션이 `--resume`으로 재개(배정 수 1 유지) |
| 18:13:14 | **PR #2** 생성(작성자 `eunseok94lee`, `agent/add-math-function-f3099a1c5dff` → `main`, `Closes #1`) |
| 18:13:26 | 봇 완료 답글: "[PR #2](…) adds `add(a, b)` with a test and is ready for your review and merge." |
| 18:14:40 | **이슈 #3** "Add mul(a, b) to math.js"(수정본에서 개입 없이 한 번에 도는지 확인) |
| 18:15:12 | 트리거 수집(32초), `accept`/`explicit`. 18:15:13 확인 답글, 워커 시작 |
| 18:15:27 | 커밋 `544fb08` push |
| 18:15:31 | **PR #4** 생성(작성자 `eunseok94lee`, `Closes #3`) |
| 18:15:42 | 봇 완료 답글. PR #2와 충돌할 수 있다는 한 문장 포함 |
| 18:17경 | SIGTERM으로 종료. 자식 `claude` 2개(PID로 확인) 종료됨 |

## 단계별 결과

| 단계 | 결과 | 확인 방법 |
| --- | --- | --- |
| 기동·설정 검사 | 통과. 저장소 미설정 → `repositoryUnset`, 저장 후 `accounts.agent = eunseok94lee` | 로그, `GET state` |
| 트리거(알림 poll) | 통과. 이슈 작성 뒤 32~40초(poll 60초) | `trigger` 행 시각, 티켓 `createdAt` |
| 스레드·평가 | 통과. `github:1`, `github:3`가 `explicitRouted`로 승인. `eval.mode=auto`였지만 명시 멘션이라 추론(inferred) 경로는 타지 않음 | `decision` 행 |
| 티켓·확인 답글 | 통과. 첫 줄 공개 문구("This is by an automated agent, not a human.") 포함 | 이슈 댓글 |
| 워커 세션·worktree | 통과. prepare 명령으로 `agent/<name>` 브랜치 worktree 생성, 워커 `sonnet` | `GET tickets`, `ps` |
| 커밋·push | 통과(수정 전에도). 작성자 = 봇 noreply 주소 | `git log -1 --format` |
| PR 생성(봇) | 수정 전 **실패**, 수정 후 통과(PR #2, #4). PR이 티켓 스레드에 묶임(`github:2`, `github:4`) | `gh pr view`, 티켓 `threads` |
| 이슈 답글 | 통과. 완료 답글에 PR 링크 | 이슈 댓글 |
| 정지 | 통과. SIGTERM에 `stopping`, 자식 종료 | 로그, `kill -0 <pid>` |

PR: https://github.com/doublesilver/superagent-e2e/pull/2, https://github.com/doublesilver/superagent-e2e/pull/4 (둘 다 열어 둠, 미머지).

## 발견한 문제와 수정

### 1. 샌드박스 안의 `gh`가 TLS 검증에 실패한다 (수정함)

- **증상:** 워커의 모든 `gh` 호출이 `tls: failed to verify certificate: x509: OSStatus -26276`로 실패했습니다. 같은 셸의 `git fetch`·`git push`는 성공했습니다. 워커는 막힘을 보고하고 사람에게 PR을 열어 달라고 요청했습니다.
- **원인:** `gh`는 Go 프로그램입니다. macOS에서 Go는 인증서 검증을 시스템 신뢰 서비스 `com.apple.trustd.agent`(mach 서비스)에 맡깁니다. Claude Code 샌드박스는 이 서비스를 기본으로 막습니다. Apple `git`은 자체 CA 번들로 검증하므로 영향이 없습니다. Claude Code의 해당 설정은 `sandbox.enableWeakerNetworkIsolation`입니다. 2.1.341 바이너리 안의 설명은 "macOS only: Allow access to com.apple.trustd.agent in the sandbox. Needed for Go-based CLI tools (gh, gcloud, terraform, etc.) to verify TLS certificates…"입니다. 같은 곳에 "Enabling this opens a potential data exfiltration vector through the trustd service"라는 경고도 있습니다.
- **실측(설정 유무만 다르게, haiku, `--setting-sources ""`, `dontAsk`, 샌드박스 `failIfUnavailable`·`allowUnsandboxedCommands: false`):**

  | `enableWeakerNetworkIsolation` | `gh-agent api user --jq .login` |
  | --- | --- |
  | 없음(false) | `x509: OSStatus -26276`, rc=1 |
  | true | `eunseok94lee`, rc=0 |

- **설정을 켜도 남는 격리(같은 조건, 설정 true):** `denyRead`에 넣은 카나리 파일 `cat`은 `Operation not permitted`로 거부됐습니다. 허용 목록 밖 `https://example.com`은 `curl_rc=56`이었고 `deny network-outbound example.com:443`이 기록됐습니다. 같은 셸의 `gh`는 동작했습니다.
- **수정:** `src/backend/profiles.ts` `isolationSettings`에서 **워커 역할에만** `sandbox.enableWeakerNetworkIsolation: true`를 넣었습니다. 오케스트레이터는 CLI를 쓰지 않으므로 그대로 둡니다. 2차 기동의 실제 `run/*.settings.json`에서 워커 2개는 `true`, 오케스트레이터는 키 없음을 확인했습니다. 006 "Isolation defaults"의 Network 항목에 이유와 위험을 적었습니다.
- **회귀 테스트:** `tests/profiles.spec.ts` "lets a worker's sandbox reach trustd so gh can verify TLS, and keeps the orchestrator's closed". 수정 전 실패(red), 수정 후 통과를 확인했습니다.
- **남는 위험:** trustd를 거친 유출 경로가 열립니다. 워커는 원래 GitHub에 쓸 수 있으므로 늘어나는 위험은 작다고 판단했지만, 이 판단 자체는 측정하지 않았습니다.

### 2. 호스트 재시작 직후 재개된 세션의 첫 턴 비용이 0으로 기록된다 (관찰, 수정 안 함)

- 2차 기동 뒤 워커의 `usage:` 값은 `costUsd: 0`이었고 `modelUsage.costUSD`는 0.247이었습니다.
- 실측: 같은 세션을 `--resume`으로 두 번 호출하면 두 번째 결과의 `modelUsage` 토큰이 1회차와 2회차의 합입니다(입력 2+2, 캐시 읽기 649+3448). 즉 `total_cost_usd`·`modelUsage`는 `--resume`을 넘어 누적되고, 코드 주석(`src/backend/cli.ts` `costs`)의 전제가 맞습니다.
- 누적 기준값은 메모리에만 있어서 호스트를 재시작하면 사라집니다. 그러면 첫 턴은 의도대로(`StreamTranslator` 생성자 주석) 0으로 기록됩니다. 패널의 비용이 재시작 횟수만큼 적게 보일 수 있습니다. 설계상 선택이라 고치지 않았습니다. 고친다면 저장된 `modelUsage[*].costUSD` 합을 기준값으로 쓰는 방법이 있습니다.

### 3. 기타 관찰

- 워커 커밋에 Claude Code 기본 트레일러 `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`가 붙고, PR 본문 끝에도 "🤖 Generated with [Claude Code]"가 붙습니다. `--setting-sources ""`로 사용자 설정을 읽지 않으니 기본 attribution이 적용된 것으로 보입니다(원인은 미검증). 공개 문구 첫 줄은 지켜졌습니다.
- 워커 셸은 `~/.claude/shell-snapshots/…`를 source합니다(Claude Code 기본 동작). 운영자 사용자로 돌렸으므로 운영자의 zsh 설정이 워커 셸에 들어갔습니다. 전용 사용자 배치에서는 `superagent`의 설정이 들어갑니다.
- `stateDir`이 `/private/tmp/claude-501` 아래라 worktree가 샌드박스 공용 쓰기 영역 안에 있었습니다. 위 "운영과 다른 점"과 같은 이유로 쓰기 격리는 이번 결과로 말할 수 없습니다.

## 비용

구독 로그인이라 청구액은 아니고 정가 기준 환산입니다(`modelUsage.costBasis: "list"`). 세션별 값은 `--resume`을 넘어 누적되는 `modelUsage[*].costUSD`의 마지막 값입니다.

| 세션 | USD |
| --- | --- |
| 오케스트레이터(sonnet, 기동부터 종료까지) | 0.2114 |
| 워커, 티켓 #1(sonnet, 2개 프로세스) | 0.2471 |
| 워커, 티켓 #3(sonnet) | 0.1454 |
| 실측 스파이크 4회(haiku: TLS 유무 2, resume 1쌍, 카나리 1) | 0.0086 |
| **합계** | **약 0.613** |

## 미검증

- 추론(inferred) 후보에 대한 `eval.mode=auto` 경로: 이번에는 명시 멘션이라 타지 않았습니다.
- 전용 `superagent` 사용자, launchd 기동(`scripts/superagent`), 백그라운드 전용 세션에서 keychain 접근.
- 티켓 간 쓰기 격리(배치가 샌드박스 공용 쓰기 영역 안이었음). 이 항목은 `w5-sandbox-writes.md`가 따로 다룹니다.
- 리뷰 피드백 처리, CI 처리, 자동 머지, 공동 작성자 트레일러 재작성 흐름: PR을 머지하지 않고 리뷰도 남기지 않았습니다.
- Feishu 소스.
- `enableWeakerNetworkIsolation`이 2.1.317(최소 지원 버전)부터 있는지: 2.1.341에서만 확인했습니다.
- trustd를 통한 유출 경로의 실제 크기.
