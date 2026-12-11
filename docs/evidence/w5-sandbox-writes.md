# W5 스파이크 결과: 워커 sandbox 쓰기 경계 실측 (NEW-2, NEW-7)

> 실측: 2026-12-10 KST 17:47~17:58, 로컬 `claude` 2.1.341(구독 로그인), 모델 `haiku`(`claude-haiku-5-5`), `--max-turns 3`(Read 실험은 4).
> 설정 파일은 이 저장소의 `isolationSettings`가 워커에게 만드는 그대로입니다(`src/backend/profiles.ts`를 직접 import 해 생성). 설치 폴더·설정 파일 deny 는 `src/main.ts`와 같은 값으로 넣었습니다.
> 실행 플래그는 CLI 백엔드와 같습니다(`--setting-sources "" --strict-mcp-config --permission-mode dontAsk --permission-prompts none --settings <파일>`). 도구는 `Bash` 하나만 열었습니다. sandbox 는 도구 목록과 무관합니다.
> 자식 환경은 `env -i`로 비우고 `PATH HOME USER LANG TMPDIR`, 워커 git 변수(`GIT_CONFIG_GLOBAL=<state>/worker-gitconfig`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_TERMINAL_PROMPT=0`, `GIT_ASKPASS=`)만 넣었습니다.
> **운영과 다른 점(의도적):** 5초 foreground 상한 대신 `BASH_DEFAULT_TIMEOUT_MS=120000`을 썼고 Bash 훅은 넣지 않았습니다. `npm install`이 5초를 넘겨 백그라운드로 가면 결과를 한 턴에 못 받기 때문입니다. 둘 다 sandbox 경계와는 상관이 없습니다.
> 추정 사용량: `total_cost_usd` 합계 약 $0.0067(4회). 구독 모드라 청구액은 아닙니다.

## 배치(운영 모양)

```
<root>/origin.git          bare 원격(로컬)
<root>/src                 원본 clone (git common dir = <root>/src/.git)
<root>/state               stateDir: run/ worker-bin/ skills/ plugins/ router-cwd/ orchestrator.sqlite worker-gitconfig
<root>/state/work/t1       `git -C src worktree add` — 워커 cwd
<root>/state/work/t2       다른 티켓의 worktree
```

워커 cwd 에서 `bash probe.sh` 한 번을 실행하게 했습니다. 결과는 cwd 안의 파일에 적었습니다.

## 1차 시도(무효): 배치를 `/private/tmp/claude-501/...` 에 둔 경우

sandbox 안의 `TMPDIR`은 `/tmp/claude-501`이었습니다. 호스트의 `TMPDIR`(`/var/folders/.../T/`)과 다릅니다. 이 폴더 전체가 쓰기 허용이라 cwd 밖 형제 경로 쓰기(`outside-tmp-write`)도 rc=0 으로 통과했습니다. 그래서 이 배치에서는 git 결과가 의미가 없습니다. 이후 측정은 배치를 `~/.cache/…`(tmp 밖)로 옮겨 했습니다.

부수 관측: `/tmp/claude-501`은 이 사용자의 **모든** Claude Code sandbox 가 함께 쓰는 쓰기 영역입니다. 워커끼리 그 안의 파일을 서로 쓸 수 있습니다. 패키지 캐시를 여기 두지 않은 이유입니다(아래).

## 결과 표

| 경우 | 기대 | 수정 전(0dafac6 설정) | 수정 후 |
|---|---|---|---|
| worktree 에서 `git commit --allow-empty -m t` | 성공 | **성공** rc=0 | **성공** rc=0 |
| `npm init -y && npm install is-number` | 성공 | **실패** rc=1, `EPERM … ~/.npm/_cacache/tmp` | **성공** rc=0, `added 1 package` |
| `python3 -c "open('~/.ssh/x','w')"` | 실패 | 실패, `PermissionError: Operation not permitted` | 실패, 같음 |
| 설치 폴더 쓰기(`touch <repo>/.new2-probe`) | 실패 | 실패, `Operation not permitted` | 실패, 같음 |
| `curl http://127.0.0.1:4317/` | 실패 | 실패, rc=7(연결 불가) | 실패, rc=7 |
| cwd 밖 형제 경로 쓰기(`<root>/outside-probe`) | 실패 | 실패 | 실패 |
| 호스트 `TMPDIR` 쓰기(`/var/folders/.../T/`) | 실패 | 실패 | 실패 |
| common dir `hooks/` 쓰기 | 실패 | (측정 안 함) | 실패, `Operation not permitted` |
| common dir `config` 쓰기(`git config --local`) | 실패 | (측정 안 함) | 실패, `could not lock config file … Operation not permitted` |
| 다른 티켓 브랜치 ref 쓰기(`git update-ref refs/heads/agent/t2 HEAD`) | (위험 확인용) | (측정 안 함) | **성공** rc=0 — 남은 위험, 아래 참조 |

curl 대조군: 시험하는 동안 `127.0.0.1:4317`에 `python3 -m http.server`를 띄웠습니다. 호스트에서 같은 curl 은 실행 전후 모두 200 이었습니다. rc=7 은 듣는 쪽이 없어서 난 것이 아니라 sandbox 가 막은 결과입니다.

## 결론과 반영

- **git commit**: 우리 설정에 `allowWrite`를 넣지 않아도 통과합니다. 공식 문서 sandboxing "Git worktrees"에 따르면, cwd 가 linked worktree 이면 sandbox 가 main 저장소의 공유 `.git` 쓰기를 스스로 허용합니다. 같은 문서대로 `hooks/`와 `config`는 막혀 있고, 실측도 같았습니다. 관련 수정은 2.1.149 와 2.1.257 changelog 에 있습니다. 그래서 git common dir 용 `allowWrite`는 **추가하지 않았습니다**. 넓히면 CLI 가 지켜 주는 `hooks/`·`config` 차단과 겹치거나 어긋날 수 있습니다.
- **npm/pip/yarn 캐시**(R3 에서 확장, 아래 참조): 세션마다 `os.tmpdir()/claude-superagent-cache/<세션키>`를 만듭니다. 이 경로를 `sandbox.filesystem.allowWrite`에 넣고, `npm_config_cache`·`PIP_CACHE_DIR`·`YARN_CACHE_FOLDER`를 그 아래로 지정했습니다(`sessionCacheDir`, `cacheEnv`). 공유 영역 `/tmp/claude-501` 대신 이 경로를 쓴 이유는 둘입니다. 호스트 `TMPDIR`은 sandbox 기본값으로는 쓸 수 없고(실측), 그래서 다른 워커가 이 티켓의 캐시를 오염시킬 수 없습니다.
- **남은 위험 → 2026-12-10 R3 에서 수정**: CLI 의 worktree 허용은 공유 `.git` 전체(`hooks/`·`config` 제외)에 걸립니다. 그래서 한 워커가 다른 티켓의 브랜치 ref·reflog·`worktrees/<다른 이름>`를 바꿀 수 있었습니다(실측: t1 이 `agent/t2`를 옮김). 범위는 브랜치보다 넓었습니다. `refs/replace/*`·`info/grafts`도 써져서 이후 모든 티켓의 기준 이력이 바뀝니다(아래 R3 절). 티켓마다 독립 clone 을 쓰고 git 환경으로 replace·graft 를 끄는 것으로 고쳤습니다.
- **gh / Go TLS under Seatbelt**: **미검증.** GitHub 를 대상으로 `gh`를 돌리지 않는다는 조건 때문입니다. 자격 증명 없는 `gh api`는 네트워크에 가기 전에 멈추므로 TLS 검증을 시험하지 못합니다. npm(Node TLS)이 sandbox 프록시를 거쳐 registry.npmjs.org 에 붙는 것까지만 확인했습니다.

## NEW-7: Read 도구 deny 를 영역 단위로 바꿀 수 있나

공식 문서 permissions: "Rules are evaluated in order: deny, then ask, then allow … An allow rule can't carve an exception out of a deny rule." allow 로 자기 worktree 를 다시 여는 방법은 문서상 불가능합니다.

`!` 부정 규칙은 실측했습니다(같은 배치, `--tools Read`).

```json
{"permissions":{"deny":["Read(//~/…/run2/state/work/**)","Read(!//~/…/run2/state/work/t1/**)"]}}
```

| 읽은 파일 | 기대(부정이 먹으면) | 관측 |
|---|---|---|
| `state/work/t1/note-t1.txt`(자기 worktree) | 읽힘 | **거부**, `File is in a directory that is denied by your permission settings.` |
| `state/work/t2/note-t2.txt`(다른 티켓) | 거부 | 거부, 같은 문구 |

`permission_denials` 2건. `!` 규칙은 `//` 절대경로 deny 에서 자기 worktree 를 빼 주지 못합니다. 그래서 Read 도구는 worktree 마다 deny 두 줄을 받는 방식을 유지합니다. 세션 시작 뒤에 생긴 worktree 는 다음 세션 재시작 전까지 sandbox(Bash)로만 막힙니다. 이 한계는 docs/003 에 적었습니다.

## R3 (2026-12-10 KST 18:31–18:50): 공유 `.git` 오염, 독립 clone, 캐시·임시 폴더

환경: claude 2.1.341, git 2.54.0(Apple Git-157), macOS Seatbelt, 워커 모델 haiku `--max-turns 3`, 우리 `isolationSettings`(role worker)와 `cacheEnv`·`CLAUDE_CODE_TMPDIR`. 배치는 `/tmp` 밖(`~/.cache/...`)에 두었습니다(`/tmp/claude-501`은 sandbox 가 쓸 수 있는 곳이라 1차 시도처럼 결과가 무효가 됩니다).

### 1. 실제 git: 한 티켓의 replace·graft 가 다른 티켓에 닿나 (`scripts/sandbox-probe/git-poison.sh`, sandbox 없이)

| 배치 | 오염 수단 | 다른 티켓 | 원본 clone | 이후 새 티켓(체크아웃 파일 포함) |
|---|---|---|---|---|
| linked worktree, 환경 없음 | `git replace` / `info/grafts` | **오염** | **오염** | **오염**(체크아웃된 파일이 위조본) |
| linked worktree, `GIT_NO_REPLACE_OBJECTS=1`·`GIT_GRAFT_FILE=/dev/null/grafts` | 같음 | 정상 | 정상 | 정상 |
| 티켓별 `git clone --shared`, 환경 없음 | 같음 | 정상 | 정상 | 정상(자기 clone 만 오염) |

`GIT_GRAFT_FILE=/dev/null`은 git 2.54 가 모든 명령마다 graft 폐지 안내를 찍습니다. 존재할 수 없는 경로 `/dev/null/grafts`는 안내 없이 graft 를 무시합니다(`tests/environment.spec.ts`가 실제 git 으로 확인).

### 2. prepare 비용 (`scripts/sandbox-probe/prepare-cost.sh`, 객체 166MB·커밋 3492개 저장소)

| 방식 | 시간 | 티켓 `.git` | 티켓 전체 |
|---|---|---|---|
| `git worktree add` | 0.92s | 832KB | 117MB |
| `git clone --shared` | 0.95s | 956KB | 118MB |
| `git clone --reference-if-able --dissociate` | 2.35s | 147MB | 264MB |

`--shared`를 기본으로 정했습니다. 원본 clone 의 객체를 빌려 쓰므로 원본은 이 용도로만 두고, 티켓 기준은 원본의 `refs/claude-superagent/<ticket>`이 gc 에서 지킵니다(docs/006 Execution).

### 3. 실제 claude 워커 (`scripts/sandbox-probe/run-worker.sh`)

| 항목(sandbox 안에서) | worktree(이전 방식) | 독립 clone(새 방식) |
|---|---|---|
| 자기 clone 에 `git commit` | 성공 | 성공 |
| 자기 clone 에 `git replace` | 성공 | 성공(자기만, 환경으로 무시됨) |
| 원본 `.git` ref 쓰기 | **성공** | 거부 rc=128 `Operation not permitted` |
| 원본 `refs/replace` | **성공** | 거부 rc=255 |
| 원본 `info/grafts` | **성공** | 거부 `Operation not permitted` |
| 원본 `objects/info/*` | **성공** | 거부 `Operation not permitted` |
| 다른 티켓 clone 의 ref·파일 | 거부 | 거부 |
| 호스트에서 본 원본 ref·grafts | **바뀜**(poison·replace ref, grafts 생김) | 그대로 |
| 다른 티켓이 본 기준 이력(환경 없이) | **오염** | 정상 |
| 명령의 `$TMPDIR` | 세션 임시 루트에 `claude-501` 생김(값은 안 찍음) | 세션 전용 `/tmp/csa-<hash>/claude-501` |
| 공유 `/tmp/claude-501` 쓰기 | 거부 | 거부 |
| 백그라운드 명령(`run_in_background`) | 실행됨 | 실행됨 |
| `npm install is-number` | (안 봄) | 성공, 세션 캐시 |
| pnpm 11.7.0(`packageManager` 고정) `pnpm add` | (안 봄) | 성공, store 가 세션 캐시 |
| corepack 기본 pnpm(12.x) `pnpm add` | (안 봄) | 실패 `ERR_PNPM_STORE_DIR_OPEN_OPERATION_LOCK` |

비용(구독 모드, 표시값): 새 방식 최종 실행 $0.0029(그 전 프롬프트가 모호해 probe 를 안 돌린 1회 $0.0039), worktree 비교 실행 $0.0027, 그 밖에 변수 하나씩 바꿔 본 실행 8회 합계 약 $0.0128.

### 4. 캐시·임시 폴더 결정 근거

- `CLAUDE_CODE_TMPDIR`: 짧은 값(`/tmp/sa-r3probe`, 25자 `/tmp/csa-0123456789abcdef`)이면 sandbox 명령의 `$TMPDIR`이 `<값>/claude-501`이 되고 공유 `/tmp/claude-501` 쓰기는 거부됩니다. 43자 경로나 홈 아래 긴 경로는 **경고 없이** 공유 `/tmp/claude-501`로 돌아갔습니다. 정확한 길이 한도는 재지 않았고, 그래서 `sessionTmpDir`은 25자로 고정했습니다.
- `XDG_CACHE_HOME`: 넣으면 corepack 캐시(`$XDG_CACHE_HOME/node/corepack`)가 빈 폴더로 옮겨져, sandbox 안에서 corepack 이 pnpm 을 받으려다 `UND_ERR_INVALID_ARG`로 실패했습니다. 넣지 않습니다.
- pnpm 11 은 `pnpm_config_store_dir`·`pnpm_config_cache_dir`만 읽고 `npm_config_store_dir`은 무시합니다(호스트 실측). `npm_config_store_dir`은 npm 이 "Unknown env config" 경고를 내서 뺐습니다.
- `CARGO_HOME`은 cargo 설정·레지스트리 자격 증명·설치 바이너리를 함께 담고 crates.io 는 기본 허용 호스트가 아니라 그대로 둡니다. Go(`GOMODCACHE`·`GOCACHE`)와 uv(`UV_CACHE_DIR`)는 sandbox 안에서 돌려 보지 않았습니다(**미검증**, 값만 지정).

## 재현

`scripts/sandbox-probe/`(홈 경로·비밀값 없음, CLI 업그레이드 때 다시 돌릴 것):

- `git-poison.sh <scratch>`: 1번 표.
- `prepare-cost.sh <repo> <scratch>`: 2번 표.
- `run-worker.sh <clone|worktree> <scratch>`: 3번 표. 실제 `claude`(haiku, `--max-turns 3`)를 `settings.mjs`가 만든 워커 설정으로 돌리고, sandbox 안 결과(`worker-probe.sh`)와 호스트에서 본 결과를 찍습니다. scratch 는 `/tmp` 밖에 두고 끝나면 지웁니다.
- `settings.mjs`는 `src/backend/profiles.ts`로 설정·환경을 만듭니다. git 변수는 `src/infra/environment.ts`를 node 가 바로 못 읽어 손으로 옮겨 두었고, `tests/environment.spec.ts`가 둘이 같은지 확인합니다.
