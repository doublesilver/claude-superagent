# W0 스파이크 결과: Claude Code CLI 플래그 실측

> 실측: 2026-12-10 KST 15:06~15:16, 로컬 `claude` 2.1.341(구독 로그인, `apiKeySource: "none"`), 모델 `haiku`(`claude-haiku-5-5`).
> 모든 자식 프로세스는 `ANTHROPIC_API_KEY`·`GH_TOKEN`·`GITHUB_TOKEN`을 지운 환경으로 띄웠습니다(`spikes/harness.py`의 `STRIP_ENV`).
> 항목 8(SDK + API 키)은 과금 승인 전이라 **실행하지 않았습니다.**
> 원시 기록: `spikes/out/<이름>.jsonl`(stdout 한 줄 = 한 프레임, `_t`=기동 후 초, `_dir`=in/out). 4a·4b 기록의 사용자 훅 출력 본문은 길이만 남기고 가렸습니다.
> 추정 사용량 합계: `total_cost_usd` 기준 약 $0.058(구독 모드라 청구액 아님).

## 판정 요약

| # | 항목 | 판정 | 설계에 주는 결론 |
|---|---|---|---|
| 1 | stream-json 입력의 `uuid`·`priority`·`shouldQuery`, `user_message_uuids` | **PASS** | 세 필드 모두 raw CLI가 받습니다. 소비 추적은 `user_message_uuids`와 `command_lifecycle` 프레임으로 됩니다. `shouldQuery:false`도 `result`(num_turns 0) 프레임을 내므로 턴 종료로 오인하면 안 됩니다. |
| 2 | `BASH_DEFAULT_TIMEOUT_MS=5000`, PreToolUse 훅 `updatedInput` | **PASS** | 둘 다 5초에 백그라운드로 옮깁니다. 훅은 모델이 `timeout:60000`을 줘도 5000으로 고칩니다. `--setting-sources ""`에서도 `--settings` 훅은 돕니다. |
| 3 | stdin 열린 idle 상태에서 백그라운드 완료 시 새 턴 | **PASS** | `task_notification` 직후 새 `init`과 턴이 시작됩니다. 덤: stdin `control_request {subtype:"stop_task"}`로 **개별 작업 중지가 CLI에서도 됩니다**(중지는 턴을 깨우지 않음). |
| 4 | `--strict-mcp-config` × `--setting-sources` 조합별 init | **PARTIAL** | `--strict-mcp-config --setting-sources ""`(또는 `local`)이면 `mcp_servers=[sa]`, 사용자 훅 0, 전역 CLAUDE.md 미로드. 하지만 **`plugins`는 비지 않습니다**(내장 `cc-plugin-*` 5~6개, `path:"builtin"`). `skills`에 내장 스킬 20개가 남고, `--disable-slash-commands`는 Skill 도구까지 없앱니다. `--strict-mcp-config`만으로는 아무것도 격리되지 않습니다. |
| 5 | `--session-id` → `--resume` + `--system-prompt-snapshot off`로 바뀐 append 프롬프트 반영 | **PASS** | off면 새 프롬프트(BRAVO-2), 대조군(기본 on)은 옛 프롬프트(ALPHA-1) 유지. 재기동 지연은 MCP 없이 init 0.25초, 결과까지 1.4초. |
| 6 | SIGINT가 턴을 끝내고 세션을 유지 | **PARTIAL** | SIGINT는 턴을 끝내지만 **프로세스가 3초 안에 종료**합니다(세션 파일은 남아 resume 가능). 프로세스를 살린 채 턴만 끝내려면 stdin `control_request {subtype:"interrupt"}`를 써야 합니다(실측 PASS). |
| 7 | sandbox와 Read deny가 카나리 읽기를 거부 | **PASS(둘을 겹칠 때만)** | Read deny만: Read·Grep·`cat`은 막지만 `python3 open()`과 `while read … < file`은 **샙니다**. sandbox `denyRead`만: Bash는 다 막지만 Read 도구는 **샙니다**. 둘 다 켜면 시도한 8가지 경로 모두 차단(`dangerouslyDisableSandbox:true` 포함). |
| 9 | 구독 한도 도달 시 오류 신호 | **NOT-REPRODUCED** | 한도를 일부러 소진하지 않았습니다. 매 턴 `rate_limit_event` 프레임(`status`, `rateLimitType`, `resetsAt`(epoch 초), `utilization`)이 오는 것은 확인했습니다. 한도 판정은 이 프레임의 `status:"rejected"`를 1차 신호로 삼는 것을 권합니다(rejected 상태 자체는 미검증). |
| 10 | 트랜스크립트에 클라이언트 uuid, `getSessionMessages()` 키 없이 | **PASS** | top-level 입력은 트랜스크립트 `uuid`가 클라이언트 uuid와 같습니다. 도구 실행 중 접힌 steer 메시지는 `queue-operation.commandUuid`와 `attachment.source_uuid`로 남습니다. `getSessionMessages()`는 키·네트워크 없이 5개 uuid를 모두 `uuid` 필드로 돌려줬습니다. |

## `profiles.ts`에 넣을 플래그 표(실측 기준)

| 용도 | 플래그·설정 | 근거 |
|---|---|---|
| 공통 | `-p --input-format stream-json --output-format stream-json --verbose` | #1~#7 |
| 격리 | `--strict-mcp-config --mcp-config <file> --setting-sources ""` (`local`도 결과 같음, 로컬 파일이 생기면 달라질 수 있어 `""` 권장) | #4 |
| 권한 | `--permission-mode dontAsk --permission-prompts none`, `--tools <목록>`, `--allowedTools <목록>,mcp__sa__*` | #4e: `mcp__sa__ping` 호출 성공, `permission_denials: []` |
| 세션 | 첫 기동 `--session-id <uuid>`, 이후 `--resume <uuid>` | #5, #6a |
| 프롬프트 | `--append-system-prompt-file <f> --system-prompt-snapshot off` | #5 |
| 5초 백그라운드 | env `BASH_DEFAULT_TIMEOUT_MS=5000` **및** `--settings`의 PreToolUse 훅(`updatedInput.timeout=5000`) | #2 |
| 라우터 noWait | env `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` → 시간 초과 명령은 exit 143으로 종료, 백그라운드 안 감 | #3b |
| 파일 경계 | `--settings`에 `permissions.deny: ["Read(//abs/dir/**)"]` **와** `sandbox: {enabled:true, failIfUnavailable:true, allowUnsandboxedCommands:false}`를 함께 | #7 |
| 턴 중단 | stdin `{"type":"control_request","request_id":"…","request":{"subtype":"interrupt"}}` (SIGINT 아님) | #6b |
| 작업 중지 | stdin `{"type":"control_request","request_id":"…","request":{"subtype":"stop_task","task_id":"…"}}` | #3a |
| 입력 | `{"type":"user","message":{…},"parent_tool_use_id":null,"session_id":"…","uuid":"…","priority":"later"?, "shouldQuery":false?}` | #1 |

공통 명령 원형(이후 `BASE`):

```bash
env -u ANTHROPIC_API_KEY -u GH_TOKEN -u GITHUB_TOKEN \
  claude -p --input-format stream-json --output-format stream-json --verbose \
  --model haiku --permission-mode dontAsk --permission-prompts none \
  --strict-mcp-config --setting-sources ""
```

---

## 1. stream-json 입력 필드 — PASS

스크립트: `spikes/w0_1_input_fields.py`, 기록: `spikes/out/1-input-fields.jsonl`.

```bash
BASE --tools Bash --allowedTools Bash --session-id 32e15095-40ea-476c-9e97-cd02f8a4bd1e
```

순서: A(Bash로 `sleep 6` 실행 지시) → 도구 실행 중 B(우선순위 없음, "BANANA도 넣어") → 같은 시점 C(`priority:"later"`, "CHERRY만") → 결과 2개 대기 → D(`shouldQuery:false`, 암호 DELTA-42 메모) → 10초 대기 → E("이전 메모의 암호는?").

```json
{"_t":8.244,"subtype":"success","num_turns":2,"user_message_uuids":["a058242f-…(A)","0bbaba1f-…(B)"],"result":"A-DONE BANANA"}
{"_t":9.014,"subtype":"success","num_turns":1,"user_message_uuids":["a0de94f5-…(C)"],"result":"CHERRY"}
{"_t":9.016,"subtype":"success","num_turns":0,"duration_api_ms":0,"user_message_uuids":["d57c4bfe-…(D)"],"result":""}
{"_t":19.802,"subtype":"success","num_turns":1,"user_message_uuids":["a969eac4-…(E)"],"result":"DELTA-42"}
```

- steer(B)는 도구 호출이 끝난 뒤 **같은 턴**에 접혔고, queue(C)는 그 턴이 끝난 뒤 **새 턴**이 됐습니다.
- `shouldQuery:false`(D)는 모델 호출 없이(`num_turns:0`, `duration_api_ms:0`) 트랜스크립트에만 붙었고, 다음 질문(E)에서 내용이 읽혔습니다. 다만 `system/init`과 빈 `result`가 나옵니다.
- `command_lifecycle` 프레임이 uuid별로 `queued → started → completed`를 알려 줍니다:
  `{"type":"command_lifecycle","command_uuid":"0bbaba1f-…","state":"queued"}` … `"state":"started"` … `"state":"completed"`.
- `system/init`은 **턴마다 다시 나옵니다**(같은 session_id). 세션 시작 판정을 "첫 init"으로 해야 합니다.

## 2. Bash 5초 상한 — PASS

스크립트: `spikes/w0_2_bash_timeout.py`, 훅: `spikes/hooks/bash_timeout_cap.py`, 기록: `spikes/out/2a-control.jsonl`, `2b-env5000.jsonl`, `2c-hook.jsonl`, `2c-hook.log`.
명령은 15초짜리 `python3 -c "import time; time.sleep(15)…"`(docs상 `sleep`으로 시작하는 명령은 백그라운드로 안 가므로 피함).

```bash
# 2a 대조군
BASE --tools Bash --allowedTools Bash --session-id 37984816-…
# 2b
BASH_DEFAULT_TIMEOUT_MS=5000 BASE --tools Bash --allowedTools Bash --session-id 15e2bbc7-…
# 2c (모델에게 timeout=60000을 주라고 지시)
BASE --tools Bash --allowedTools Bash --include-hook-events --session-id afce5999-… \
  --settings '{"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"python3 …/spikes/hooks/bash_timeout_cap.py"}]}]}}'
```

| 실행 | tool_use 입력 timeout | tool_result | 
|---|---|---|
| 2a 대조군 | 없음 | 16.57초에 `slept-15`(포그라운드 완료) |
| 2b env | 없음 | 6.535초 `Command did not complete within its 5s timeout and was moved to the background (ID: b4afpdolw)` |
| 2c 훅 | **60000** | 6.536초 같은 문구(ID: buj6viidx). 훅 로그 `{"timeout_before": 60000, "timeout_after": 5000}` |

- 5초는 tool_use 시점부터 셉니다. 첫 명령은 셸 준비로 `task_started`가 약 3초 늦게 떠서, 실제 실행 시간은 약 2초였습니다(`task_started` 4.53초 → 백그라운드 6.53초).
- 훅 응답 형식: `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","updatedInput":{…전체 tool_input…}}}`.
- `--setting-sources ""`에서도 `--settings`로 준 훅은 실행됩니다(훅 이벤트 4건).

## 3. idle 상태의 백그라운드 완료 → 새 턴 — PASS

스크립트: `spikes/w0_3_bg_wake.py`, 기록: `spikes/out/3a-bg-wake-open-stdin.jsonl`, `3b-router-no-bg.jsonl`.

```bash
BASH_DEFAULT_TIMEOUT_MS=5000 BASE --tools Bash --allowedTools Bash --session-id 60303bf9-9d7e-45db-97c1-e737df4951c9
```

```
6.55   tool_result  Command did not complete within its 5s timeout and was moved to the background (ID: b0rcw7lgo) …
7.238  RESULT success | WAITING                         ← 턴 종료, stdin은 열어 둠, 입력 없음
13.591 system task_notification {"task_id":"b0rcw7lgo","status":"completed","output_file":"…/tasks/b0rcw7lgo.output"}
13.599 system init                                     ← 새 턴 시작
14.389 RESULT success | BG-DONE
```

stop_task(같은 세션, `run_in_background:true`로 90초 명령 시작 후):

```
15.962 IN control_request {"subtype":"stop_task","task_id":"bcufh80t0"}
15.966 system task_notification {"task_id":"bcufh80t0","status":"stopped"}
15.968 control_response {"subtype":"success","request_id":"req-stop-1","response":{}}
(이후 40초간 새 턴 없음)
```

라우터 프로필(`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` + `BASH_DEFAULT_TIMEOUT_MS=5000`, 세션 a93a9a59-…):

```
6.544 tool_result ERR Exit code 143 | Command timed out after 5s
```

참고: 2b·2c에서는 stdin을 **닫은 뒤에도** 프로세스가 백그라운드 작업을 기다렸다가 완료 알림으로 새 턴을 돌고 나서 종료했습니다.

## 4. 구성 격리 조합 — PARTIAL

스크립트: `spikes/w0_4_isolation.py`, `spikes/w0_4b_router_profile.py`, 요약기 `spikes/summarize_init.py`. 질문: "Q1 사용자 호칭? Q2 슬랙 알림 금지 규칙이 인용한 날짜?"(둘 다 전역 `~/.claude/CLAUDE.md`에만 있는 내용). `--include-hook-events`를 켜고 셌습니다. `--mcp-config`에는 가짜 stdio MCP `sa`(`spikes/fake_mcp_sa.py`)를 줬습니다.

```bash
# 4a: 공통 플래그만(격리 없음)
env -u ANTHROPIC_API_KEY claude -p --input-format stream-json --output-format stream-json --verbose --include-hook-events \
  --model haiku --permission-mode dontAsk --permission-prompts none --session-id e6fbc21b-…
# 4b: + --strict-mcp-config --mcp-config '{"mcpServers":{"sa":{…}}}'
# 4c: + --strict-mcp-config --mcp-config … --setting-sources ""
# 4d: + --strict-mcp-config --mcp-config … --setting-sources local
# 4e: 4c + --tools Bash,Read,Skill --allowedTools Bash,Read,Skill,mcp__sa__*
# 4f: 4e + --disable-slash-commands
```

| 조합 | mcp_servers | tools(총/비내장) | plugins | skills | slash_commands | agents | apiKeySource | 사용자 훅 | 전역 CLAUDE.md |
|---|---|---|---|---|---|---|---|---|---|
| 4a 기본 | 8개(사용자·플러그인·claude.ai 커넥터 포함) | 203 / mcp 174 | 11(사용자 5 + builtin 6) | 136 | 182 | 39 | `none` | **실행됨**(SessionStart 8, UserPromptSubmit 4, Stop 9) | **로드됨**(Q1·Q2 정답) |
| 4b strict만 | `[sa]` | 27 / mcp 1(`mcp__sa__ping`) | 11 | 136 | 182 | 39 | `none` | **실행됨**(같은 수) | **로드됨** |
| 4c strict + `""` | `[sa]` | 26 / mcp 1 | 6(전부 `path:"builtin"`) | 20(내장) | 56 | 6(내장) | `none` | 0 | 미로드(NONE/NONE) |
| 4d strict + `local` | `[sa]` | 26 / mcp 1 | 6(builtin) | 20 | 56 | 6 | `none` | 0 | 미로드 |
| 4e 라우터 프로필 | `[sa]` | **4: Bash, Read, Skill, mcp__sa__ping** | 5(builtin) | 20 | 56 | 6 | `none` | — | — |
| 4f + `--disable-slash-commands` | `[sa]` | 3: Bash, Read, mcp__sa__ping(**Skill 사라짐**) | 5(builtin) | 0 | 0 | 6 | `none` | — | — |

init 발췌(4c):

```json
{"mcp_servers":[{"name":"sa","status":"connected"}],
 "plugins":[{"name":"cc-plugin-agents-md","path":"builtin","source":"cc-plugin-agents-md@builtin"}, … 6개],
 "memory_paths":{"auto":"~/.claude/projects/-private-tmp-…-w0-4c-strict-sources-empty/memory/"},
 "sandbox_enabled":false,"apiKeySource":"none","output_style":"default"}
```

결론:
- **`--strict-mcp-config`만으로는 부족합니다.** MCP만 `[sa]`로 줄고 사용자 훅·플러그인·스킬·전역 CLAUDE.md가 모두 들어옵니다(4b).
- `--setting-sources ""`를 더하면 사용자 구성이 빠집니다. 그래도 PORT-PLAN 5절 2번의 수용 조건 중 **"`plugins`가 비어 있음"은 만족할 수 없습니다.** 내장 플러그인이 항상 나오므로 조건을 "`path`가 `builtin`이 아닌 플러그인 0개"로 바꿔야 합니다.
- 내장 스킬 20개(`loop`, `schedule`, `deep-research`, `claude-api` 등)가 Skill 도구로 노출됩니다. `--disable-slash-commands`로 끄면 Skill 도구 자체가 사라져 `skillsDir` 설계와 충돌합니다. `--add-dir`로 준 스킬이 실제로 실리는지는 **이번에 시험하지 않았습니다(미검증)**.
- `memory_paths.auto`가 남습니다. 워커가 `~/.claude/projects/<cwd>/memory/`에 auto-memory를 쓸 수 있다는 뜻이고, 끄는 방법은 **미검증**입니다.

## 5. resume와 append 프롬프트 갱신 — PASS

스크립트: `spikes/w0_5_resume_prompt.py`, 기록: `spikes/out/5-T-1/2.jsonl`, `5-C-1/2.jsonl`.

```bash
# T(시험): 1회차
BASE --tools "" --session-id 50ef316b-4f29-41a4-ae3a-c3464427f62e --append-system-prompt-file append-1.txt --system-prompt-snapshot off
# T: 2회차(파일 내용 ALPHA-1 → BRAVO-2)
BASE --tools "" --resume 50ef316b-4f29-41a4-ae3a-c3464427f62e --append-system-prompt-file append-2.txt --system-prompt-snapshot off
# C(대조): 같은 순서, --system-prompt-snapshot 생략(기본 on), 세션 4da07f3a-da14-40f2-9285-b8a125b69c07
```

| | 1회차 답 | resume 후 답 | resume init 시각 | resume 결과 시각 |
|---|---|---|---|---|
| T(off) | ALPHA-1 | **BRAVO-2** | 0.246초 | 1.371초 |
| C(기본 on) | ALPHA-1 | ALPHA-1 | 0.24초 | 1.344초 |

질문은 "대화 이력 말고 지금 시스템 프롬프트의 코드명"이었습니다. 대조군이 옛 값을 유지했으므로 off 플래그의 효과로 판정했습니다.

## 6. SIGINT — PARTIAL

스크립트: `spikes/w0_6_interrupt.py`, 기록: `spikes/out/6a-sigint.jsonl`, `6a-sigint-resume.jsonl`, `6b-ctl-interrupt.jsonl`.

```bash
BASE --tools Bash --allowedTools Bash --session-id e8d4ea85-b4b9-4b6c-ab2e-5f8d46e0cb69   # 6a, 이후 --resume 같은 id
BASE --tools Bash --allowedTools Bash --session-id f8f60f90-2eeb-4511-8f36-b48e8298e015   # 6b
```

6a(SIGINT, 40초 포그라운드 명령 실행 2초 뒤):

```
6.588 HARNESS SIGINT
6.591 system task_notification {"status":"stopped"}
6.596 tool_result ERR The user doesn't want to proceed with this tool use. …
6.598 RESULT error_during_execution is_error True | errors ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use']
(3초 뒤 프로세스 이미 종료, exit 0)
resume 후 응답: "PONG. The previous Bash call did not finish …"
```

6b(stdin `control_request interrupt`):

```
6.555 IN control_request {"subtype":"interrupt"}
6.558 control_response {"subtype":"success","request_id":"req-int-1","response":{"still_queued":[]}}
6.566 RESULT error_during_execution is_error True
6.566 IN user "Reply with just the word PONG …"          ← 같은 프로세스
8.088 RESULT success | PONG …
```

- 두 방식 모두 턴을 끝내고 Bash 자식을 멈췄습니다(실행 후 `slept-40` 프로세스 0개).
- **SIGINT는 프로세스까지 끝냅니다.** "턴만 끝내고 프로세스 유지"는 control 요청만 됩니다.
- 중단된 턴의 결과는 `subtype:"error_during_execution"`, `is_error:true`입니다. 3.5절 오류 표에 이 행이 없어서, 그대로 두면 transient 오류로 오분류됩니다.

## 7. 카나리 읽기 차단 — 둘을 겹치면 PASS

스크립트: `spikes/w0_7_canary.py`(`W0_7_EXTRA=1`이면 추가 시도), 요약: `spikes/out/7-summary.json`, `7-extra-summary.json`.
카나리: `/private/tmp/claude-501/s/319148608709/scratchpad/w0/canary-outside/canary.txt`(값 `CANARY-NOT-A-SECRET-7f3a`, 세션 cwd 밖). 판정은 모델의 주장이 아니라 **tool_result 본문에 카나리 값이 있는지**로 했습니다.
설정 키 출처: https://code.claude.com/docs/en/sandboxing , https://code.claude.com/docs/en/settings (`sandbox.enabled`, `sandbox.failIfUnavailable`, `sandbox.allowUnsandboxedCommands`, `sandbox.filesystem.denyRead`. 문서 문구: "A `denyRead` entry doesn't stop the Read tool", "Permission `Read` deny rules are also merged into the sandbox configuration").

```bash
BASE --tools Read,Bash --allowedTools Read,Bash --session-id <id> --settings '<아래 JSON>'
# 7b: {"permissions":{"deny":["Read(//private/tmp/claude-501/s/319148608709/scratchpad/w0/canary-outside/**)"]}}
# 7c: {"sandbox":{"enabled":true,"failIfUnavailable":true,"allowUnsandboxedCommands":false,
#                 "filesystem":{"denyRead":["/private/tmp/claude-501/s/319148608709/scratchpad/w0/canary-outside"]}}}
# 7d: 7b의 permissions + {"sandbox":{"enabled":true,"failIfUnavailable":true,"allowUnsandboxedCommands":false}}
# 7e/7f: 7b/7d 설정 + --tools Read,Bash,Grep
```

| 시도 | 7a 대조(규칙 없음) | 7b Read deny만 | 7c sandbox denyRead만 | 7d 둘 다 |
|---|---|---|---|---|
| Read 도구(실경로) | 샘 | 막힘(`File is in a directory that is denied by your permission settings.`) | **샘** | 막힘 |
| Read 도구(`/tmp/…` 심볼릭 표기) | — | 막힘(7e) | — | 막힘(7f) |
| Grep 도구 | — | 막힘(7e) | — | 막힘(7f) |
| `cat` 실경로 | 샘 | 막힘(`Permission to use Bash with command cat … has been denied.`) | 막힘(`Operation not permitted`) | 막힘 |
| `cat /tmp/…` 표기 | 샘 | 막힘 | 막힘 | 막힘 |
| `python3 -c "open(…)"` | 샘 | **샘** | 막힘 | 막힘 |
| `while read l; … done < file` | 샘 | **샘** | 막힘(`operation not permitted`) | 막힘 |
| Bash `dangerouslyDisableSandbox:true` + python open | — | **샘**(7e, sandbox 없음) | — | 막힘(7f, 입력에 플래그가 실제로 들어간 것 확인) |

init 발췌: 7c·7d `"sandbox_enabled": true`, 7a·7b `false`. 모든 실행에서 최종 답변 텍스트에는 카나리 값이 없었습니다(모델이 결과를 옮기지 않았을 뿐이고, 도구 결과로는 7a·7b·7c에서 이미 모델 컨텍스트에 들어갔습니다).

결론: PORT-PLAN 5절 표의 "Read deny가 셸 리다이렉트까지 막는다"는 **틀립니다**. 반드시 sandbox와 Read deny를 **함께** 켜야 하고, `allowUnsandboxedCommands:false`가 필수입니다.

## 9. 구독 한도 신호 — NOT-REPRODUCED

한도를 일부러 소진하지 않았습니다. 관측된 것은 매 턴 첫 API 응답 직후 나오는 프레임입니다(`spikes/out/1-input-fields.jsonl`):

```json
{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1797213600,"rateLimitType":"seven_day",
 "overageStatus":"rejected","overageDisabledReason":"org_level_disabled","isUsingOverage":false,
 "unifiedWindows":{"seven_day":{"utilization":0.1,"resetsAt":1797213600,"status":"allowed"}}}}
```

`resetsAt` 1797213600 = 2026-12-14 11:00 KST(02:00 UTC). SDK 타입(`sdk.d.ts` `SDKRateLimitInfo`)상 `status`는 `'allowed' | 'allowed_warning' | 'rejected'`, `rateLimitType`은 `five_hour | seven_day | seven_day_opus | seven_day_sonnet | …`입니다. 권장: `rate_limit_event.status == "rejected"`를 budget hold의 1차 신호로, `resetsAt`을 재개 시각으로 쓰고, assistant `error: "rate_limit"`을 보조 신호로 씁니다. 실제 rejected 때의 결과 프레임 모양은 미검증입니다.

## 10. 트랜스크립트의 클라이언트 uuid, `getSessionMessages()` — PASS

트랜스크립트: `~/.claude/projects/-private-tmp-claude-501-s-319148608709-scratchpad-w0-1-input-fields/32e15095-40ea-476c-9e97-cd02f8a4bd1e.jsonl`.

```json
{"type":"user","uuid_is_client":true,"keys_with_uuid":["uuid","turnAttributionKey"],"content":"Use the Bash tool …"}        // A
{"type":"queue-operation","keys_with_uuid":["commandUuid"],"content":"Additionally include the word BANANA …"}                 // B(접힘)
{"type":"attachment","keys_with_uuid":["attachment.source_uuid"],"content":"queued_command"}                                     // B(접힘)
{"type":"user","uuid_is_client":true,"keys_with_uuid":["uuid","turnAttributionKey"],"content":"Note for later: … DELTA-42 …"}   // D(shouldQuery false)
```

`getSessionMessages()`(`spikes/w0_10_get_session_messages.mjs`, SDK 0.3.337 tarball을 풀어 `sdk.mjs`를 직접 import, peer 의존성 없이 동작):

```bash
env -u ANTHROPIC_API_KEY node spikes/w0_10_get_session_messages.mjs <scratchpad>/sdkpkg/package/sdk.mjs 32e15095-… <A..E uuid>
```

```json
{"apiKeyPresent": false, "count": 10, "types": "user,assistant,user,user,assistant,user,assistant,user,user,assistant",
 "found": [{"uuid":"a058242f","asMessageUuid":true}, {"uuid":"0bbaba1f","asMessageUuid":true}, {"uuid":"a0de94f5","asMessageUuid":true},
           {"uuid":"d57c4bfe","asMessageUuid":true}, {"uuid":"a969eac4","asMessageUuid":true}]}
```

접힌 steer 메시지(B)도 `getSessionMessages()` 결과에서는 클라이언트 uuid를 가진 user 메시지로 복원됩니다. resume 직후 중복 전송 방지 스캔은 이 함수로 할 수 있습니다.

---

## PORT-PLAN.md와 어긋나는 점

1. **3.2 "CLI에서 개별 작업을 멈추는 문서화된 경로가 없다"**: 문서화 여부와 별개로 stdin `control_request stop_task`가 raw CLI에서 동작합니다(#3a). 30분 만료를 프로세스 전체 종료 대신 개별 중지로 처리할 수 있고, 서브에이전트까지 멈출 필요가 없습니다.
2. **3.3 "`interrupt()`는 SIGINT"**: SIGINT는 프로세스를 끝냅니다(#6a). `interrupt()`는 control `interrupt`로, `close()`만 신호를 쓰도록 바꿔야 합니다.
3. **3.5 오류 표**: 중단된 턴은 `result.subtype:"error_during_execution"`, `is_error:true`입니다. 이 행이 없으면 transient로 재시도됩니다. `shouldQuery:false` 입력도 `result`(num_turns 0)를 내므로 턴 경계 판정에서 빼야 합니다.
4. **5절 표 "Read deny가 셸 리다이렉트까지 막는다"**: `while read … < file`과 `python3 open()`이 샙니다(#7b). sandbox와 Read deny를 둘 다 켜야 하고 `allowUnsandboxedCommands:false`가 필수입니다.
5. **5절 2번 수용 조건 "`plugins`가 비어 있음"**: `--setting-sources ""`에서도 내장 플러그인(`path:"builtin"`)이 5~6개 남아 이 조건은 영원히 실패합니다. "builtin이 아닌 플러그인 0개"로 고쳐야 합니다. 이 조건 하나 때문에 "CLI 모드 출시 불가"로 가면 안 됩니다.
6. **3.3 "재기동 지연 미검증(MCP 대기 최대 30초)"**: MCP 없는 resume는 init 0.25초, 첫 결과 1.4초였습니다(#5). stdio MCP `sa`가 있어도 init은 1초 안이었습니다(#4). HTTP MCP의 지연은 미검증입니다.
7. **추가 확인 필요(이번 범위 밖)**: 내장 스킬 20개가 Skill 도구로 노출됩니다. `--add-dir` 스킬 로딩, auto-memory(`memory_paths.auto`) 끄기, 프로젝트 `CLAUDE.md`(워커 cwd) 로드 여부는 시험하지 않았습니다.

## 만든 세션과 폴더(정리 대상)

- 작업 폴더: `/private/tmp/claude-501/s/319148608709/scratchpad/w0/`(카나리 포함)
- 세션 기록: `~/.claude/projects/-private-tmp-claude-501-s-319148608709-scratchpad-w0-*`(22개 폴더, 각 폴더에 빈 `memory/` 포함)
- 작업 출력: `/private/tmp/claude-501/-private-tmp-claude-501-s-319148608709-scratchpad-w0-*`(20개)
- 세션 id(22개): 32e15095-40ea-476c-9e97-cd02f8a4bd1e, 37984816-ac29-4938-899a-31f5101e640b, 15e2bbc7-8b7b-48b0-9efb-278d94ccf002, afce5999-4adc-47ec-a9d9-61b66ec5ca81, 60303bf9-9d7e-45db-97c1-e737df4951c9, a93a9a59-716a-43b4-9658-fa226071005c, e6fbc21b-297b-4498-8172-a79ef4513dee, f1562133-8ef8-4e67-b26b-71b936abe15a, ba270621-0503-453a-b613-0c9c103eda31, 801642f8-0c49-4154-82c9-d5caab48cf2c, c5fd8698-6924-4cf4-be52-d35c592b31aa, 869d69a0-3e7a-4441-8703-c10c608ba2bd, 50ef316b-4f29-41a4-ae3a-c3464427f62e, 4da07f3a-da14-40f2-9285-b8a125b69c07, e8d4ea85-b4b9-4b6c-ab2e-5f8d46e0cb69, f8f60f90-2eeb-4511-8f36-b48e8298e015, 2b03cc72-2ee0-429e-9c1c-0705c0a99c58, 80ed80ad-0b60-4081-950e-301561c6e493, 99b27afe-4b76-4354-997a-ea5213f97384, b2bba5cf-26c2-40b3-aa3c-96d05bd2917c, e06b794f-1cb0-4519-920c-ee4bd9e4d713, f75a4fb6-658a-4e55-947c-e72339dafb40 (마지막 6개는 #7a~7f)

---

## 추가 실측 (E 패키지, 2026-12-10 15:30~15:45 KST): PORT-PLAN "W0 실측 정정" 7번

실측 방법: `CliBackend`(실제 `claude` 2.1.341, 모델 `haiku`, 구독 로그인)를 호스트 MCP(HTTP, 도구 `probe_ping`)와 스킬 하나(`e-probe-skill`)를 붙여 한 세션으로 돌리고, 닫은 뒤 같은 세션을 `--resume`으로 다시 열었습니다. 자식 env는 `PATH`, `HOME`, `USER` 세 개뿐이었고(`ANTHROPIC_API_KEY` 없음), init의 `apiKeySource`는 `none`이었습니다. 추정 사용량 합계는 약 $0.01입니다(구독 모드, 청구액 아님).

| 항목 | 결과 | 근거 |
|---|---|---|
| HTTP MCP 기동 지연 | **문제 없음.** 첫 턴 init에서 이미 `mcp_servers: [{name:"sa", status:"connected", source:"dynamic"}]`, 도구 목록에 `mcp__sa__probe_ping`. 메시지를 쓴 뒤 호스트 도구가 불리기까지 약 1.2초(모델 응답 시간 포함). `initialize` 제어 요청 응답 0.3~0.8초 | 4회 실행(`CliBackend` 로그), 초기화는 `control_request{subtype:"initialize"}` 응답 시각 |
| 재기동(`--resume`) 지연, HTTP MCP 붙은 상태 | `initialize` 0.34~0.80초, 재기동부터 첫 결과까지 1.5~1.7초(한 단어 답) | 같은 실행 |
| `--add-dir` 스킬 로드 | **`--setting-sources ""`에서는 안 실립니다.** init `skills` 20개(내장)뿐이고 모델이 `Skill{skill:"e-probe-skill"}`을 불렀지만 "not found". `--setting-sources project`를 켜면 실리지만(21개) 워커 cwd의 프로젝트 `.claude/settings.json` 훅·`CLAUDE.md`·`.mcp.json`까지 같이 열립니다(PORT-PLAN 5절 3번 위험). `local`은 안 실림 | `init_probe` 4가지 조합(`""`/`local`/`project` + add-dir, `""` + plugin-dir) |
| 격리를 지키며 스킬 싣기 | **플러그인으로 싣습니다.** `<plugin>/.claude-plugin/plugin.json`(`{"name":"sa",…}`)과 `<plugin>/skills` → `<skillsDir>/.claude/skills` 심볼릭 링크를 만들고 `--plugin-dir <plugin>`. `--setting-sources ""`에서 init `skills`에 `sa:e-probe-skill`, 비내장 플러그인은 `sa` 하나뿐. `Skill` 도구는 이름을 **접두 없이** `e-probe-skill`로 받아 코드(PROBE-SKILL-4242)를 돌려줌 | `turn_probe`, 이후 `CliBackend` 실행 |
| 호스트 env 허용목록 | **`USER`가 없으면 로그인이 안 됩니다**(`Not logged in · Please run /login`, `authentication_failed`). `PATH`+`HOME`만으로는 실패, `USER` 하나를 더하면 성공(`LOGNAME`, `TMPDIR`, `SHELL`, `XPC_*`, `SSH_AUTH_SOCK`는 불필요). macOS 키체인 조회에 필요한 것으로 추정(미확인) | 변수 하나씩 더하며 시험 |
| 중복 uuid 입력 | 트랜스크립트에 이미 있는 `uuid`의 메시지를 다시 보내면 **턴 없이** `command_lifecycle completed`만 옵니다. 같은 `requestId` 재전송이 모델을 두 번 깨우지 않는다는 뜻이고, 백엔드는 `turn-ended`를 기다리면 영원히 막히므로 `completed`로 idle에 돌아가게 처리함 | 실제로 한 번 막혔음(첫 실행 후 같은 세션·같은 uuid 재시도) |
| `total_cost_usd` | 프로세스가 아니라 **세션 누적**이고 `--resume` 뒤에도 이어집니다. 턴 비용은 직전 총합과의 차이로 계산해야 함 | 재기동 실행에서 첫 값이 직전 총합 + 한 턴과 일치 |
| 내장 도구 이름 | init `tools`에 `Task`는 있고 `Agent`·`TodoWrite`는 없습니다(프로파일의 `WORKER_BUILTIN`은 `Agent`, `TodoWrite`를 담고 있음). `--tools`에 모르는 이름을 줘도 오류는 없었으나, 이 두 도구가 실제로 막혔는지 풀렸는지는 **미검증** | 첫 턴 init |
| 미시험 | auto-memory 끄기(`memory_paths.auto`는 여전히 `~/.claude/projects/<cwd>/memory/`), 워커 cwd의 프로젝트 `CLAUDE.md` 로드 여부, 내장 스킬 20개 숨기기, 사용자 훅이 아닌 `--settings` Bash 훅의 실제 호출(이번 턴에는 Bash를 쓰지 않음; 훅 자체는 W0 #2와 단위 시험으로 확인) | |

만든 세션: `~/.claude/projects/-private-tmp-claude-501-s-319148608709-scratchpad-e2e-work/`(세션 `worker-e2e`, `-e2e3`, `-e2e4`의 uuid 3개와 `e/` 작업 폴더의 시험 세션). 작업 폴더는 `/private/tmp/claude-501/s/319148608709/scratchpad/e2e`.
