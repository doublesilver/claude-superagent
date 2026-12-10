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
- **npm/pip/yarn 캐시**: 세션마다 `os.tmpdir()/claude-superagent-cache/<세션키>`를 만듭니다. 이 경로를 `sandbox.filesystem.allowWrite`에 넣고, `npm_config_cache`·`PIP_CACHE_DIR`·`YARN_CACHE_FOLDER`를 그 아래로 지정했습니다(`sessionCacheDir`, `cacheEnv`). 공유 영역 `/tmp/claude-501` 대신 이 경로를 쓴 이유는 둘입니다. 호스트 `TMPDIR`은 sandbox 기본값으로는 쓸 수 없고(실측), 그래서 다른 워커가 이 티켓의 캐시를 오염시킬 수 없습니다.
- **남은 위험(미수정)**: CLI 의 worktree 허용은 공유 `.git` 전체(`hooks/`·`config` 제외)에 걸립니다. 그래서 한 워커가 다른 티켓의 브랜치 ref·reflog·`worktrees/<다른 이름>`를 바꿀 수 있습니다(실측: t1 이 `agent/t2`를 옮김). 이를 막으려면 다른 티켓 브랜치를 하나하나 `denyWrite`해야 합니다. 브랜치 이름은 prepare 명령이 정해 호스트가 모르므로 이번에는 넣지 않았습니다.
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

## 재현

스크립트는 세션 scratchpad 에 두었다가 지웠습니다. 다시 하려면 위 배치를 만든 뒤 `isolationSettings({ cwd: <state>/work/t1, stateDir: <state>, claudeConfigDir: ~/.claude, denyRead: [<config>, <state>/run], denyWrite: [<repo>, <config>], role: 'worker', cacheDir: sessionCacheDir('worker-t1') })`의 JSON 을 `--settings`로, `cacheEnv(...)`를 환경으로 넘겨 `claude -p`를 위 플래그로 실행합니다.
