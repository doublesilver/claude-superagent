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

---

## Run 2 (independent clone)

> 실측: 2026-12-10 KST 18:52~18:59, 브랜치 `port/claude` HEAD 7a6125c + 아래 수정 1건(커밋 안 함), `pnpm build` 산출물 `lib/main.js`. 같은 `claude` 2.1.341(구독), 같은 테스트 저장소 `doublesilver/superagent-e2e`, 같은 봇 `eunseok94lee`.
> 결론: prepare를 티켓별 `git clone --shared`로 바꾼 흐름이 끝까지 돌았습니다(PR #6). 다만 1차 시도는 **봇 `gh` 자격증명 폴더를 `isolation.agentSecretPaths`에 넣은 설정에서 워커의 `gh`와 `git push`가 모두 실패**했고, 수정 뒤 같은 티켓이 이어서 PR을 열었습니다.

### Run 1과 다른 점

| 항목 | Run 1 | Run 2 |
| --- | --- | --- |
| 작업 폴더 | 세션 임시 폴더 `/private/tmp/claude-501/...`(샌드박스 공용 쓰기 영역) | `~/.cache/csa-e2e2`(공용 쓰기 영역 밖). 상태, 클론, 로그, 봇 `gh` 폴더가 모두 여기 |
| 봇 `gh` 폴더 | `isolation.agentSecretPaths` 밖(기본값은 `~/.config/gh-agent`) | `~/.cache/csa-e2e2/gh-agent`를 `agentSecretPaths`에 지정(문서 006의 의도된 설정) |
| prepare | `git worktree add` | 006 예시 그대로 `git fetch` → `git clone --shared --no-checkout` → `remote set-url` → `checkout -b` |
| 모델·포트 | orchestrator·worker `sonnet`, 4317 | 같음, 포트 4318 |
| 봇 로그인 | 임시 폴더 | `gh auth token -u eunseok94lee`를 파이프로 `gh auth login --with-token`(토큰은 출력·기록 안 함). `gh auth logout`은 쓰지 않음 |
| 알림 | | 시작 전 봇의 읽지 않은 알림 2건(Run 1 이슈 #1·#3)을 읽음 처리해 옛 이슈가 새 티켓이 되지 않게 함 |

### 타임라인 (KST)

| 시각 | 일 |
| --- | --- |
| 18:52:40 | **이슈 #5** "Add div(a, b) to math.js"(본문에 `@eunseok94lee`, `div`와 0 나눗셈 오류, 테스트 1개) |
| 18:53:28 | 트리거 수집(48초), 티켓 생성. 18:53:29 봇 확인 답글 |
| 18:53:2x | prepare로 독립 클론 생성(`.git` 폴더, 아래 확인) |
| 18:53:55 | **실패:** 워커가 로컬 커밋 `5179f8d`까지 하고 push·PR 불가를 보고. 봇 답글 "my sandbox blocks the GitHub sign-in" |
| 18:54~18:57 | 원인 실측(아래), 수정, 회귀 테스트, `pnpm check`, 서버 재기동 |
| 18:57:51 | 이슈 #5에 운영자 후속 댓글("sign-in problem is fixed now. Please push the branch and open the PR") |
| 18:58:53 | 봇 확인 답글. 같은 티켓·같은 워커 세션이 재개됨(배정 수 1) |
| 18:59:03 | **PR #6** 생성(작성자 `eunseok94lee`, `agent/add-div-function-5fa80a8c7766` → `main`, `Closes #5`) |
| 18:59:14 | 봇 완료 답글에 PR 링크 |
| 18:59:2x | SIGTERM, `stopping`. 서버와 자식 `claude` 2개를 PID로 확인했고 모두 종료됨 |

### 단계별 결과

| 단계 | 결과 | 확인 방법 |
| --- | --- | --- |
| 기동·설정 | 통과. 저장소 미설정 → 저장 후 재시작 → `ready`, `accounts.agent = eunseok94lee` | 로그 |
| 트리거·평가 | 통과. 명시 멘션이라 `explicit` 승인 | 티켓 `strength: explicit` |
| prepare(독립 클론) | 통과. `<ticket dir>/.git`이 **폴더**(gitdir 파일 아님), `objects/info/alternates`가 소스 클론의 `objects`를 가리키고 `git rev-parse --git-common-dir`이 `.git`(자기 것). 소스 클론에 `refs/claude-superagent/<ticket>` ref가 생김 | `test -d .git`, `cat .git/objects/info/alternates` |
| 워커 커밋 | 통과. 작성자 봇 noreply 주소, **본문 비어 있음**(`Co-Authored-By` 없음). 원격 API의 커밋 메시지도 제목 한 줄뿐 | `git log -1 --format=%B`, `gh api .../commits/<branch>` |
| push·PR(봇) | 수정 전 **실패**, 수정 후 통과(PR #6). 작성자 `eunseok94lee` | `gh pr view 6` |
| PR 본문 | `Generated with Claude Code` **없음**(attribution off). 공개 문구 첫 줄, 검증 한 줄, 다른 PR과의 충돌 가능성, `Closes #5`만 있음 | `gh pr view 6 --json body` |
| 완료 답글 | 통과. PR 링크 포함 | 이슈 댓글 |
| 정지 | 통과 | 로그, `kill -0 <pid>` |

PR: https://github.com/doublesilver/superagent-e2e/pull/6 (열어 둠, 미머지). 이슈 #5도 열려 있음.

### 발견한 문제와 수정

**워커 샌드박스가 에이전트 `gh` 자격증명 폴더를 읽지 못한다 (수정함)**

- **증상:** 워커의 모든 `gh` 호출이 `failed to load config: open ~/.cache/csa-e2e2/gh-agent/config.yml: operation not permitted`로 실패했고, `git push`는 credential helper(`gh-agent auth git-credential`)가 같은 오류를 내 `could not read Username`으로 실패했습니다. 워커는 로컬 커밋 뒤 막힘을 보고했습니다.
- **원인:** `isolationSettings`는 에이전트 자격증명 폴더를 모든 세션의 `permissions.deny`에 `Read(...)`로 넣고, 워커의 `sandbox.filesystem.denyRead`에는 넣지 않았습니다(코드와 테스트는 "워커의 `gh`와 `git push`는 여전히 읽는다"는 전제). 그런데 Claude Code 2.1.341은 `Read` deny 규칙을 샌드박스 읽기 차단에도 반영합니다. Run 1에서는 봇 폴더가 `agentSecretPaths` 밖이어서 드러나지 않았습니다.
- **실측(haiku, `--setting-sources ""`, 샌드박스 `failIfUnavailable`, `dontAsk`):** 같은 파일을 `python3 open()`으로 읽기.

  | 설정 | 결과 |
  | --- | --- |
  | deny 없음 | 내용 출력 |
  | `permissions.deny: Read(dir)`, `Read(dir/**)` | `Traceback`(읽기 거부) |
  | 위 deny + `sandbox.filesystem.allowRead: [dir]` | 내용 출력 |
  | 위 deny + allowRead 상태에서 `Read` 도구로 읽기 | `File is in a directory that is denied by your permission settings` |

- **수정:** `src/backend/profiles.ts`에서 **워커에만** `sandbox.filesystem.allowRead`에 `agentSecretPaths`를 추가했습니다. 오케스트레이터는 그대로(셸도 못 읽음). Read 도구 차단은 유지됩니다.
- **회귀 테스트:** `tests/profiles.spec.ts` "denies every session's Read tool the agent's gh and lark-cli credentials…"에 워커 `allowRead` 포함, 오케스트레이터 미포함 단언을 추가. 수정을 되돌리면 이 테스트가 실패하는 것을 확인했습니다(red). `pnpm check`(1448개 테스트 통과)와 빌드 통과.
- **격리를 약화하지 않았는가:** 워커 셸이 봇 자격증명 폴더를 읽는 것은 문서 006이 이미 적은 동작(`a worker's shell still reads them for gh, git push and lark-cli`)이고, 그 전제를 실제로 성립시킨 것입니다. 다른 보호 경로(`~/.config/gh`, `~/.ssh`, 상태 폴더 등)와 오케스트레이터 쪽은 바뀌지 않았습니다.

### 비용

구독 로그인이라 청구액이 아니라 정가 환산입니다. 값은 `--resume`을 넘어 누적되는 `modelUsage[*].costUSD`의 마지막 값입니다.

| 세션 | USD |
| --- | --- |
| 오케스트레이터(재기동 이후분만 기록됨) | 0.139 |
| 워커, 티켓 #5(재기동 전후 누적) | 0.338 |
| 실측 스파이크(haiku, 약 7회 성공분) | 약 0.08 |
| **합계(하한)** | **약 0.56** |

재기동 전 오케스트레이터 비용은 메모리에만 있어 빠졌고(Run 1의 관찰 2와 같음), 스파이크 중 파싱 실패로 결과를 못 본 호출 몇 회는 합계에 넣지 못했습니다. 실제는 이보다 약간 큽니다.

### 미검증

- 티켓 **둘 이상**을 동시에 돌렸을 때 독립 클론끼리 서로의 `.git`을 못 쓰는지(이번 실행은 티켓 1개). 단일 티켓에서 확인한 것은 `.git`이 자기 폴더라는 점뿐입니다.
- `replace` ref·graft를 워커가 심었을 때의 차단(007·006의 `GIT_NO_REPLACE_OBJECTS` 등)은 이번 흐름에서 시도하지 않았습니다.
- 소스 클론의 `gc`·prune과 `--shared` 클론의 객체 유실, 티켓 종료 후 `refs/claude-superagent/<ticket>` 정리.
- 쓰기 격리 자체: 작업 폴더가 공용 쓰기 영역 밖으로 옮겨졌지만 쓰기 차단을 시험하는 입력은 넣지 않았습니다(`w5-sandbox-writes.md`).
- 전용 `superagent` 사용자, launchd 기동, Feishu, 리뷰·CI·자동 머지 처리는 Run 1과 같이 미검증입니다.
- 이 수정이 Claude Code 2.1.317(최소 지원)에서도 같은지: 2.1.341에서만 확인했습니다.
