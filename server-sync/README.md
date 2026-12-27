# server-sync

An extension that keeps one pipaya server (the **follower**) and another (the **primary**) in step, both ways: its settings and, box by box, what is installed there — extensions, their settings, skill files, helper roles, global AGENTS.md, global model instructions and model providers — so two servers you use behave the same without configuring each by hand.

The status panel opens on **Connections**. **Devices** contains the per-device switches and restore actions on hosts with the device API. **Sync scope** contains the item lists, rules editor and server backups. Tab selection stays on the client. Sharing and device warnings remain visible across tabs.

The settings form is available in English and Korean. The extension ships `SyncSettings.svelte` for the existing `extension.settings` slot. It runs with full app access. First use requires approval on each device. Changed UI code asks again unless automatic trust for extension updates is enabled. If the custom UI is unavailable, awaiting approval or disabled, the standard editor shows role, pause and **Settings section**. Choose **Follower connection** to pair. The selector changes only what is shown, never the role or permissions. Role-specific sections are labeled and may be inspected even while the other role is active. The standard editor saves all edited sections together, including edits hidden by the selector, and remembers the last saved section on that server. Use **General** to collapse the list. No custom code approval is needed for this form.

Save before leaving the page or reloading extensions: drafts are local to this open editor and never persist a pairing link. The compact editor keeps pause visible. Expand **Server connection** to set the role, pair a follower or switch to the standard editor; a new follower without an address starts here. Expand **Server address and device name** only for manual setup. **Sync permissions** summarizes enabled switches, not effective access. **Cross-server sessions** controls peer access. Only one section opens at a time. Switching sections keeps edits; edited sections are marked and Save and Discard appear only after changes. Choose items in `syncignore`, not in the permission controls. On a follower, **Disconnect** cancels a pending snapshot, including an automatic one. Once changes are being applied, the action is locked until the sync finishes so it cannot leave a partial write without its baseline. Wait for the button to become available and then disconnect. A short poll skips intermediate progress updates; the final status is still shown.

One file on purpose (`index.ts`): a server from before 0.8.4 busts the module cache for the entry file alone, so a
folder extension kept running its old helper after a reload and failed with "Export named X not found".

## Optional cross-server sessions (0.23.0)

Requires a pipaya server with the Server Sync peer bridge on **each** machine. Pair followers normally first. No new port or incoming connection to a follower is required. Leave the feature off unless you trust every participating server: a message can start an agent run with the destination’s permissions.

Choose **one** policy on the primary:

- **Automatic (off by default):** Leave **Allowed followers** empty and turn on **Automatically connect syncing followers**. Skip to step 3. **Trust every paired device, not just your servers:** even a regular device token can imitate a pull and polling, list sessions and send messages that start agents. Revoke that device or switch to manual mode to exclude it. A nonempty list with automatic mode disables the bridge.
- **Manual (default):** Follow steps 1–2 to restrict participants by device ID.

1. On the primary, find each paired server’s **device ID** (`GET /devices/tokens` → `tokens[].id` as administrator). Verify which pairing belongs to which machine. Never paste a bearer token, connection code or URL into the allowlist.
2. Under Server Sync, set **Primary alias** (default `primary`) and **Allowed followers**, e.g. `desktop=0123456789abcdef,맥북=fedcba9876543210` using your actual IDs. Up to 64 unique pairs; use unique aliases of 1–30 letters, digits, `_` or `-`, ignoring case. Blank blocks all followers; invalid or duplicate entries fail closed. A display name alone grants nothing.
3. Turn on **Connect sessions across servers** on the primary and each participating follower. Remote lists show session names and working/idle status only, not titles or paths. Permitted servers can send messages that start runs. On each **destination**, enable remote reading, creation and management separately as needed. All four switches default off, are not synced and reset on pairing, role or address changes. Upgrading does not enable management.
4. Ask the agent to use `peer(action="servers")`, then `peer(action="list", server="desktop")` or `peer(action="send", to="맥북/review", message="Please review the latest change.")`. Local `@name` still means this server. Files are not shared.

**Remote administration.** Check the full alias before acting, e.g. `peer(action="close", name="desktop/review")`. Update pipaya and Server Sync on all participants, including the primary relay. Older hops refuse management rather than silently dropping options. **With automatic discovery, every paired device can exercise the permissions you grant.**

- **Read** allows recent transcripts. Even without management, `count=1` now returns the newest visible user or assistant message in full (truncated below 32,000 characters with a marker). Larger counts keep the per-message limit.
- On current hosts, managed `get` shows `cwd` (session home), `activeDir` (temporary override) and `workDir` (effective directory). A plain list never includes paths.
- **Create** starts sessions with the destination’s defaults. **Create + management** allows a title, purpose, an existing working directory allowed there (newer servers also accept `~/` and paths relative to their own default directory), provider, model and thinking level.
- **Management** allows inspecting session status, stopping runs, closing and reopening sessions, changing handles, purposes and model settings, listing models, managing groups, steering a run or sending without waking it. It also exposes answerable questions and allows answering built-in `ask_user` questions by `toolCallId`, not approval requests. Changing an existing title or home directory requires local approval and is unavailable remotely.
- Only the same calling session on the same authenticated pairing can delete a session it created remotely. Re-pairing loses that right. Busy sessions cannot be closed or deleted. **Management + read** is required to inspect or retract queued messages or read tool calls and results.

Automatic discovery waits for a successful regular snapshot request and then a peer poll from the same authenticated device. Use `peer(action="servers")` for the actual addresses, e.g. `desktop-0123456789ab`. Each alias has a cleaned display label and a fixed suffix derived from the authenticated device ID, not the reported follower ID. Duplicate or primary aliases are rejected. Up to 64 recent pulls (one per device) are tracked in memory. Pulls expire after three sync intervals (minimum 3 minutes, maximum 10 minutes); longer intervals can cause gaps. After expiry, restart or a peer policy change, wait for another pull and poll.

In automatic mode the primary also accepts a short label such as `desktop` (case-insensitive) if it identifies one online device. Full aliases and the primary name take precedence. A label that looks like a generated address cannot stand in for one. A known namesake still paired but offline blocks short lookup even after its pull expires. Once a renamed device gets a new alias after expiry, it releases the previous short name. The primary remembers up to 64 device labels in memory, then requires full addresses until the bridge resets. Restarting or changing peer policy clears this history. **Labels are self-reported, not proof of identity.** Confirm the full address with `peer(action="servers")` before sending or creating work. Omit `server` for this machine.

`Not delivered` means a pre-delivery refusal, e.g. a missing session, disabled permissions, a queue timeout before hand-off to a follower (`unavailable`) or the receiver’s message limit. On current servers a full queue or an unusable destination folder is also a definite refusal. No paths or filesystem errors travel in the rejection. A timeout after hand-off, dropped connection or unrecognized failure means **delivery uncertain**; check before resending. Older bridges may only report a generic failure. Remote sends and creates have no automatic completion reports: ask for a reply in the message.

The primary relays the text in memory, not end-to-end encrypted. Use HTTPS or a trusted private network. The pairing credential is used only for authentication, never forwarded to another follower. No settings, keys or files are attached to peer requests. Messages, session metadata and transcripts can themselves contain secrets: do not send them or enable reads for untrusted peers. The primary authenticates a paired, eligible **device** that recently polled, not a human, a session or the state of the remote software. Each trusted extension enforces its own local opt-in. A device credential holder can impersonate that server and its session names.

Only one extension can own the peer bridge at a time. A conflict leaves normal sync running. Registration retries automatically, backing off from 1.5 to 30 seconds while enabled. Followers register their presence immediately, then keep one receive request open for up to six seconds. A queued call wakes the receiver immediately. The wake-up carries no payload: a new authenticated poll takes the work, so losing a wake-up does not lose the request. Older primaries still work with the 1.5-second polling interval. A stalled receive times out after 8 seconds; polling retries with up to 6 seconds of backoff. User actions are never automatically resent. They cannot send requests, even discovery, before the first successful poll. A silent follower disappears after 10 seconds. The primary queues at most 8 calls per destination and accepts 32 concurrent calls; queued requests time out after 12 seconds and are never automatically redelivered. After sleep, the primary checks deadlines before handing out work or accepting a reply. Updated followers also check the remaining lifetime before starting work. If the return connection fails transiently, the follower can resend **only the result** twice for the same job and pairing before expiry. This does not restart work or guarantee delivery. Followers keep polling during slow calls, with at most four jobs in progress. Pause sync or disable the feature to stop participating. In manual mode remove a mapping to withdraw access, or revoke the paired device to stop both sync and peer access. Pairing again requires a fresh ID and opt-in.

**If sync works but no peers appear**, check `server_sync(action="status")` on each server. `peer.registered` means the local bridge is active, not that another server is online. The primary reports `recentPolls` (last 10 seconds) and, in automatic mode, `recentPulls` (unexpired discovery records). These counts are not authorization checks. `peer.state` explains what to check:

- `waiting-for-sync`: the primary needs a fresh regular pull from this device, then a poll. If a previously visible follower loses its lease early, it can bring one scheduled pull forward (at most once per 30 seconds). With intervals beyond the ten-minute lease cap, normal expiry still waits for scheduled sync. This does not override a pause or failure backoff. `polled` means the last poll succeeded; older primaries may also return an empty poll before discovery.
- `denied` or `auth-required`: the follower stopped polling after a policy refusal or HTTP 401/403. With both extensions updated, a later successful sync resumes polling only if the primary explicitly allows that same pairing. Disallowed devices stay disconnected. Recovery never resends a message. With an older primary, re-enable the feature after restoring access.
- `pairing-required` or `consent-required`: use the primary’s pairing code, not a legacy admin token. After verifying the pairing, turn the feature off and on to approve that exact address and device credential. Sync alone cannot grant consent. For `grant-write-failed`, check write access to the extension data folder first.
- `invalid-policy`, `empty-allowlist`, `bridge-conflict` or `unsupported`: check the primary policy, competing bridge providers or server version. `device-check-failed` means the primary could not verify devices. `relay-unavailable` means polling failed and will retry.

### 서버 간 세션 연결

먼저 각 서버를 연결하고 기준 서버에서 한 가지 방식을 선택하세요.

- **자동:** **허용할 팔로워**를 비우고 **동기화 팔로워 자동 연결**을 켜세요(기본 꺼짐). 목록과 함께 쓰면 연결이 차단됩니다. **페어링한 모든 기기를 신뢰할 때만 사용하세요.** 일반 기기 토큰으로도 동기화와 폴링을 흉내 내 세션을 보고 메시지로 에이전트를 실행할 수 있습니다. 특정 기기를 차단하려면 페어링을 취소하거나 수동 방식으로 전환하세요.
- **수동(기본):** **허용할 팔로워**에 `desktop=기기ID,맥북=다른기기ID` 형식으로 입력합니다. 연결 토큰이 아니라 기준 서버의 기기 ID를 사용하세요.

자동 방식은 같은 인증 기기의 정상 스냅샷 요청과 이후 폴링을 확인합니다. 표시 이름에 인증 기기 ID에서 만든 접미사를 붙입니다(예: `desktop-0123456789ab`). 중복 또는 기준 서버와 같은 별칭은 거부합니다. 최대 64대까지 기억하며 동기화 주기의 3배(최소 3분, 최대 10분)가 지나거나 서버 재시작·연결 정책 변경 후에는 다시 동기화하고 폴링해야 합니다.

기준 서버와 참여할 팔로워에서 각각 **서버 간 세션 연결**을 켜면 `peer(action="servers")`로 상대를 찾고 `@맥북/review` 같은 주소로 메시지를 보낼 수 있습니다. 대화 읽기·세션 만들기·세션 관리는 받는 서버에서 각각 허용하세요. 네 설정 모두 기본으로 꺼져 있고 다른 서버에 복사되지 않으며, 페어링하거나 역할·주소를 바꾸면 초기화됩니다. 업데이트만으로 관리 권한이 켜지지 않습니다.

**원격 세션 관리.** 전체 별칭을 확인하고 `peer(action="close", name="desktop/review")`처럼 요청하세요. 중계하는 기준 서버를 포함해 참여하는 모든 서버의 pipaya와 Server Sync를 업데이트하세요. 구버전이 있으면 옵션을 빼고 실행하는 대신 관리 요청을 거부합니다. **자동 연결을 켜면 페어링한 모든 기기가 허용한 권한을 쓸 수 있습니다.**

- **대화 읽기**를 허용하면 관리 권한 없이도 `count=1`로 가장 최근에 표시된 사용자 또는 에이전트 메시지 전문을 읽을 수 있습니다. 너무 길면 32,000자 미만으로 줄이고 잘렸다고 표시합니다. 두 개 이상 읽을 때는 기존 메시지당 길이 제한을 유지합니다.
- 최신 서버는 관리 권한이 있을 때 `get`으로 세션 기본 폴더(`cwd`), 임시 폴더(`activeDir`), 실제 작업 폴더(`workDir`)를 구분해 보여 줍니다. 일반 목록에는 경로를 표시하지 않습니다.
- **세션 만들기**는 받는 서버의 기본 설정을 사용합니다. **관리도 허용**하면 제목·목적·작업 폴더(기존 절대 경로 또는 최신 서버에서 `~/`·상대 경로)·제공자·모델·사고 수준을 지정할 수 있습니다.
- **세션 관리**로 상태 확인, 실행 중단, 세션 닫기·다시 열기, 이름·목적·모델 설정 변경, 모델 목록 조회, 그룹 관리, 실행 중 지시 전송, 실행 없이 메시지 남기기가 가능합니다. 내장 `ask_user` 질문을 보고 `toolCallId`로 답할 수 있지만 승인 요청에는 답할 수 없습니다. 기존 세션의 제목과 홈 폴더 변경은 현지 승인이 필요해 원격으로 할 수 없습니다.
- 삭제는 같은 페어링에서 원격으로 세션을 만든 호출 세션만 할 수 있습니다. 다시 페어링하면 삭제 권한이 사라집니다. 작업 중인 세션은 닫거나 삭제할 수 없습니다. 대기 메시지 확인·취소와 도구 호출·결과 읽기에는 **관리와 대화 읽기**가 모두 필요합니다.

자동 연결에서는 대소문자를 구분하지 않고, 온라인 기기 하나만 가리키는 짧은 이름(예: `desktop`)도 쓸 수 있습니다. 기준 서버 이름과 전체 별칭이 우선이며, 전체 별칭 형식의 이름은 축약형으로 쓸 수 없습니다. 연결된 동명 기기가 오프라인이면 동기화 기록이 만료돼도 짧은 이름을 거부합니다. 이름을 바꾼 기기가 기록 만료 후 새 별칭을 받으면 이전 짧은 이름은 다시 쓸 수 있습니다. 기준 서버는 기기 이름을 메모리에 최대 64개까지 기억하고, 초과하면 전체 별칭만 받습니다. 재시작하거나 연결 정책이 바뀌면 이 기록이 초기화됩니다. 이름은 기기가 직접 보고하므로 전송·생성 전 `peer(action="servers")`로 전체 별칭을 확인하세요. 현재 서버에는 `server`를 생략하세요.

다른 확장이 연결 기능을 사용 중이면 일반 동기화는 유지하고, 등록을 1.5초부터 최대 30초 간격으로 재시도합니다. 팔로워는 시작할 때 접속 상태를 알린 뒤 수신 요청 하나를 최대 6초간 열어 둡니다. 요청이 도착하면 신호를 받고 새로 인증한 요청으로 작업을 가져옵니다. 신호를 놓쳐도 아직 넘기지 않은 작업은 대기열에 남습니다. 구버전 기준 서버에는 기존 1.5초 간격으로 접속합니다. 수신 요청이 8초간 응답하지 않거나 통신 오류가 나면 재시도 간격을 최대 6초까지 늘리며 사용자 요청을 자동으로 재전송하지 않습니다.

절전에서 복귀하면 기준 서버는 12초가 지난 작업을 넘기거나 뒤늦은 결과를 받지 않습니다. 양쪽을 업데이트하면 팔로워도 작업 시작 전에 남은 시간을 확인합니다. 결과를 돌려보내다가 일시적으로 끊기면 같은 작업과 기기 연결에 한해 만료 전에 **결과만** 최대 두 번 다시 보냅니다. 작업 자체는 반복하지 않으며 결과 전달이 보장되지는 않습니다.

`Not delivered`는 세션 없음, 권한 없음, 수신 한도 초과, 대기열 가득 참, 원격 작업 폴더 오류, 팔로워에 넘기기 전 대기 시간 초과(`unavailable`) 등으로 전달되지 않았다는 뜻입니다. 팔로워는 최대 네 작업을 동시에 처리하며 느린 작업 중에도 계속 폴링합니다. 전달 후 시간 초과·연결 끊김·알 수 없는 실패는 `delivery uncertain`으로 표시됩니다. 구버전에서는 구체적인 사유가 없을 수 있으므로 재전송 전에 전달 여부를 확인하세요. 원격 전송·생성은 완료 알림이 없으니 답이 필요하면 메시지에 회신을 요청하세요.

원격 목록에는 세션 이름과 작업 상태만 표시되며 제목과 경로는 포함되지 않습니다. 허용한 서버는 메시지를 보내 에이전트를 실행할 수 있습니다. 기준 서버는 최근 폴링한 허용 기기의 인증 정보만 확인합니다. 상대 프로그램의 상태나 개별 세션의 신원은 확인하지 못하며, 각 서버의 확장이 자체적으로 참여 설정을 적용합니다. 기준 서버가 메시지와 응답을 중계하므로 신뢰할 수 있는 서버끼리만 연결하고 민감한 내용은 보내지 마세요. 동기화를 일시 중지하거나 연결 기능을 끄면 참여가 중단됩니다. 접근을 차단하려면 허용 목록에서 지우거나 기기 연결을 취소하세요.

**동기화는 되는데 상대 서버가 보이지 않으면** 양쪽에서 `server_sync(action="status")`의 `peer`를 확인하세요. `registered`는 이 서버의 연결 기능이 활성화됐다는 뜻이며 다른 서버가 온라인이라는 뜻은 아닙니다. 기준 서버의 `recentPolls`는 최근 10초 안에 폴링한 기기 수, 자동 방식의 `recentPulls`는 아직 유효한 동기화 기록 수입니다. 이 숫자만으로 접근 권한을 판단할 수는 없습니다. `peer.state`에 따라 다음 항목을 확인하세요.

- `waiting-for-sync`: 기준 서버에서 이 기기의 다음 정상 동기화와 그 이후 폴링을 기다립니다. 정상 연결 후 기준 서버 재시작 등으로 등록이 일찍 풀린 경우 다음 정기 동기화를 한 번 앞당깁니다(30초당 최대 한 번). 동기화 간격이 10분보다 길어 등록이 만료된 경우에는 정기 동기화를 기다립니다. 일시 중지나 동기화 실패 후 대기 중에는 앞당기지 않습니다. `polled`는 마지막 폴링이 성공했다는 뜻입니다. 이전 버전의 기준 서버는 동기화 전에도 빈 응답을 보낼 수 있습니다.
- `denied` 또는 `auth-required`: 기준 서버가 접근을 거부했거나 HTTP 401/403으로 응답해 폴링을 중단했습니다. 양쪽 확장이 최신 버전이면 이후 같은 기기의 동기화가 성공하고 기준 서버가 참여를 허용할 때만 폴링을 재개합니다. 복구되어도 메시지를 다시 보내지 않습니다. 이전 버전의 기준 서버라면 접근 권한을 복구한 뒤 연결 기능을 다시 켜세요.
- `pairing-required` 또는 `consent-required`: 관리자 토큰 대신 기준 서버의 연결 코드로 페어링해야 합니다. 연결 상대를 확인한 뒤 기능을 껐다 켜면 해당 주소와 기기 인증 정보에 한해 참여를 승인합니다. 동기화만으로는 승인되지 않습니다. `grant-write-failed`라면 먼저 확장 데이터 폴더의 쓰기 권한을 확인하세요.
- `invalid-policy`, `empty-allowlist`, `bridge-conflict`, `unsupported`: 기준 서버의 정책, 다른 확장의 연결 기능 사용 여부, 서버 버전을 확인하세요. `device-check-failed`는 기준 서버가 기기를 확인하지 못한 상태이고 `relay-unavailable`은 폴링에 실패해 재시도하는 상태입니다.

## What it syncs

**Every row of the server's `settings` table** by default: the eleven core rows (`default_model`, `default_workdir`,
`system_model`, `image_model`, `mcp_servers`, `compaction`, `retention`, `skills`, `disabled_tools`,
`disabled_subagents`, `delegate_policy`) and any other row either side holds, such as `voice_input`, `fallback_model`,
`model_roles`, `guard`, `default_system_prompt`, `schedule_history_days`, `acp_failover`, `acp_compaction`, or a key a
newer app adds. Nothing has to be listed: to keep a row on one server, exclude it with `settings/<key>` in `syncignore`.

**Never synced, whatever the rules say** (`NEVER_SYNCED`): this server's own state and machine-bound rows —
`sidebar_icons` (project IDs, paths and uploaded pictures belong to the local sidebar),
`device_id`, `default_approval`, `retention_state`, `session_retention_state`, `voice_input_test` (each server tests its
own path to the speech service), `acp_profiles` (CLI accounts: local config folders, login state, proxy passwords),
`acp_tty_migrated`, `acp_session_mode`. Rows keyed per session, profile or provider (`acp_catalog:<id>`,
`endpoint_default:<…>`, `handoff_note:<session>`, `account_email:<id>`, `upstream_missing:<id>`) never travel either.
Voice keys are not settings rows. They stay pinned in `credentials`; only the separate opt-in below can fill an empty slot.

Extra keys can still be added in the settings form (`keys`, comma separated) to mirror a row neither side holds yet.

## Device settings

Use an administrator connection to choose devices, change sync groups, or restore a device. Paired clients can request a sync but cannot edit these controls.

The app keeps theme, language, shortcuts, sounds and input behavior on each device. On the extension's page, under
**기기 설정 동기화**, turn on the devices that should share them. The first device fills missing values. **Turning a device back on
replaces edits made while it was off with existing shared values.** On one server, edits merge field by field;
the shared copy wins a conflict on the same field. If two devices assign the same shortcut to different actions,
shortcut sync pauses on the conflicting device until you choose different keys. Other groups still sync.

Between servers, each `device/<group>` is one item. If both servers edit the same group before syncing, the
primary wins the entire group, even if the edits were to different fields.

- Syncing is opt-in per device ID (every device starts off). A new desktop or browser window may get a new device ID
  and need to opt in again; native mobile retains its ID. Zoom, terminal look and the new-chat connection are never shared.
- **맞출 항목** turns a group on or off by writing its rule to `syncignore.ui`. Each active field is backed up before it
  first syncs and kept through toggles. Disabled groups stay local with their backups saved; re-enable a group before
  restoring it.
- **끄고 이전 설정 복원** turns syncing off for a device and restores its backed-up values (the app must be open on that
  device), skipping disabled groups. Unconfirmed values are kept for a manual retry with the device open. Sync stays off.
- The shared copy, the devices and their previous values are in `extension-data/server-sync/device-prefs.json`.
- It reads `GET /device-prefs` and `GET /notifications/devices`. Applying or restoring changes requires `pi.api`
  and a server supporting quiet `POST /device-prefs/:deviceId/changes`. The original 0.12.4 server lacks quiet POST:
  it can list reports, but the extension cannot apply or restore changes and never falls back to a non-quiet request.
  A compatible server waits up to 10 seconds for an acknowledgement; no response or a pending change defers normal sync.
  Older servers without `device_prefs_reported` are polled every 30 seconds.

## What stays on one machine (0.21.0+)

Nothing bound to one machine is sent, overwritten, or deleted by default. "Bound" means: a secret, a loopback address
(any spelling: `localhost.`, `[::ffff:127.0.0.1]`, `[::]`, …), an address with a user or password in it, a home-folder
path, a program this machine starts, or a runtime file.

| Item | Stays on each server |
|---|---|
| Settings rows | a row named like a secret (`api_key`, `github_token`), a row holding a secret (by field name, a filled secret container, or too deep to tell) or a machine-bound value; `default_workdir` (built-in rule `settings/default_workdir`, re-include with `!settings/default_workdir`); the per-project parts of `skills` and `disabled_subagents`. A malformed row from a peer is skipped, never applied. |
| MCP servers | Only common HTTP(S) entries travel, including `displayName`, `enabled`, tool filters, `skills`, `allowSkills` and the matching icon. Local programs, paths, loopback and credential-bearing URLs stay local even under `!mcp/*`. Existing credentials never move to another URL or disappear on peer deletion. A primary older than 0.19 gets no MCP push. |
| Extension settings | fields the manifest marks `secret`/`password` or named like one, and any value with such a field inside; machine-bound values; any address-like value (by field name, a URL, a `host:port`, or such a value nested in an object) while this server keeps a token and the peer's names another server (or none). A field once marked secret here stays secret (`secret-fields.json`), even if a peer's manifest drops the mark; if that record cannot be read or written, extensions are not synced. An extension whose declarations cannot be read sends and takes nothing, and is left out of backups. |
| Extension folders | every file the sync does not manage (dependencies, caches, hidden files, binaries, files too large to copy) carries over when an extension is replaced; if one cannot, the folder stays as it was. |
| Packaged roles, templates, icons and raster assets | yes, including tracked removals | |
| Model and skill favorites | yes | |
| Model connections | everything outside the server's own `PUT` schema (allowlist: `name`, `baseUrl`, `api`, `authRequired`, `icon`, `maxConcurrent`, `models` with their schema fields), so keys, proxy, status and unknown fields stay; a connection to this machine. A connection that has keys is never removed by a restore. A connection that moved on the primary keeps its address here while this server holds its key (moving it would erase the key): the page lists it. |
| API keys | voice keys outside the dedicated opt-in; a key pinned to a local address; a key goes only to a connection at the same address as on the primary (`apiKeyOrigins`), so a same-named connection elsewhere gets none. |
| Backups | hold only what sync may change; restore merges back like a pull. |

The inspect view lists built-in rules with `source: "builtin"` and gives each local item its reason.

**The primary decides the list.** The follower offers the keys it holds (names only); the primary answers with the
keys both sides mirror — its own rows plus the follower's, minus what its `syncignore` excludes. A row then missing on
one side means "deleted there" or "made here first": the two-way rules below decide which.

**Never synced:** conversations, sessions, events, logins (oauth), and this extension's own settings. Those stay per-server. API keys and tokens only with the option in "Secrets" below.

## Both ways, the primary wins

A follower and its primary are kept in step **both ways**. What was changed on one side since the last sync goes to the
other; when both changed the same item, the primary's value wins. The follower keeps what both had at the last sync
(hashes only, never values) in `extension-data/server-sync/sync-base.json` to tell "changed here" from "changed there".

| Item | Both ways | Only primary → follower |
|---|---|---|
| Settings rows (앱 설정) | yes, removals too | |
| Extension settings values | yes, without tokens or keys | tokens/keys with the secrets option |
| Global model instructions | yes, including tracked removals | |
| Skill text, legacy helper roles, AGENTS.md | yes, new and edited ones (a removed file comes back) | |
| Model connections | yes, without the API key | API keys with the secrets option |
| Extension installs and code, the apps' extension list and on/off | | yes |

- The **first sync** of each box (a new connection, a box just turned on) only pulls, as before: the primary's values
  are taken, and what was only on the follower stays there and is not sent up.
- A follower's change is sent to the primary's `push` method, which saves it through the primary's own routes (so its
  apps hear about it). It takes only what it mirrors anyway, never a secret, an install or code, and only while its
  role is primary. The primary keeps its own secrets when it takes extension settings.
- A primary older than 0.14.0 has no `push`: the follower then only pulls, as before.
- Excluding an item forgets its history; re-included later, it starts by pulling.
- **Per-PC values.** The working directory stays on each server (built-in rule `settings/default_workdir`); re-included with `!settings/default_workdir`, it is taken only when that folder exists on the receiving PC (both ways), otherwise each server keeps its own and the follower's page says so. Individual MCP servers (`mcp/<name>`) can be included or excluded per server without affecting the rest.

## File-based sync rules (`syncignore` + `syncignore.ui`)

Instead of per-category checkboxes, what syncs on each server is controlled by two plain-text `.gitignore`-style files
that never overwrite each other (neither is synced to peers):

- **Server rules** — `extension-data/server-sync/syncignore`: pre-created automatically on server startup with role
  defaults so you can inspect or edit it directly on the server (or via the `server_sync_rules` agent tool,
  `scope: "server"`).
- **Client UI rules** — `extension-data/server-sync/syncignore.ui`: edited from the pipaya app's **클라이언트 규칙 편집**
  panel (or via `server_sync_rules` / `setRules` with `scope: "client"`).

Both layers are evaluated in order — **server `syncignore` first, then client `syncignore.ui` on top** — so edits in the
app never clobber hand-edited server rules (and server file edits never wipe client overrides). Use `!pattern` in
`syncignore.ui` to re-include items excluded by the server file, or add extra exclusions on top. Both the **primary**
(what it serves and accepts on push) and each **follower** (what it pulls and pushes) evaluate their own two files.

### Syntax and namespaces

- Blank lines and `#` comments are ignored; `*`, `**`, `?` are globs; `!pattern` re-includes; **last matching rule wins**.
- Trailing `/` is optional; unanchored patterns (no `/`) match any segment (e.g. `*.tmp`, `browser-bridge`); `*` matches everything (whitelist mode with `!`).

| Namespace | What it matches |
|---|---|
| `settings/<key>` | App settings rows: every row of the `settings` table (`default_model`, `voice_input`, `fallback_model`, …) except `NEVER_SYNCED` |
| `mcp/<name>` | Individual MCP servers by name (merged per server on both pull and push; `settings/mcp_servers` aliases `mcp/*`) |
| `extensions/<id>` | Server extension install, settings, client list/states, and local code (or target one aspect via `extensions/<id>/{install,settings,client,code}`) |
| `skills/<name>[/<file>]` | `~/.agents/skills/<name>` folders and individual files inside them (excluded local files are never pruned) |
| `subagents/<name>[/<file>]` | `SUBAGENT.md`, `icon.png`, Markdown, text and raster references; legacy `<name>.md` and `<name>.png` |
| `models/<filename>.md` | Global model instructions, including the `.md` suffix |
| `templates/<name>` | Global prompt templates (`templates/<name>.md` also works) |
| `icons/{tools,mcp,server,client}/<name>.png` | Tool and extension logos; excluding the MCP or extension excludes its icon too |
| `client/favModels`, `client/favSkills` | Model and skill favorites; not the sidebar or folders |
| `device/{shortcuts,voice,display,sound,input}` | App settings of the devices turned on in the page (see [Device settings](#device-settings)) |
| `providers/<id>/icons` | Provider and model logos, including referenced uploads |
| `agents-md` | `~/.agents/AGENTS.md` (`AGENTS.md` also works) |
| `providers/<id>` | Custom model providers (`custom_providers`) |
| `agent-extensions/<name>` | `~/.agents/extensions` files and folders (requires **직접 만든 확장도 복사**) |
| `secrets/voice/{file,realtime}` | Exact rules only. Both secrets switches and an authorized pairing required. |
| `files/portable/<scope>/**`, `files/extension-data/<id>/portable/**` | Public JSON in explicitly shared folders only. |
| `secrets/mcp/<name>` | Off by default. To fill missing credentials from the primary, enable both secret switches and add the literal `!secrets/mcp/docs` (replace `docs` with the MCP name) as the last matching rule on **both** servers. For scoped wildcards, see Secrets below. Local values win. |
| `secrets/providers/<id>` | Model API keys (requires both secret switches) |
| `secrets/extensions/<id>[/<key>]` | Extension secret settings (requires both secret switches) |

```gitignore
# Exclude local-only MCP servers and a desktop-only skill
mcp/obsidian-*
skills/browser-bridge
settings/default_workdir

# Or whitelist mode: exclude everything, then re-include specific items
# *
# !settings/default_model
# !mcp/search
# !skills/orchestrate
```

### Defaults, security switches, and compatibility

- **Default `syncignore` (0.22.0)**: Both sides exclude `settings/default_workdir`, `settings/guard`, `secrets/**`, `agent-extensions/**`, and `extensions/*/code`. New followers also exclude `extensions/*/install` and `extensions/*/client`. Existing custom rules are kept. Only unchanged 0.21 templates without UI overrides, legacy settings or enabled security switches migrate automatically.
- **Pair only servers you trust.** The first sync can replace global instructions, skills, roles and provider settings. Review both rule files before pairing. To keep a whole category local, add e.g. `subagents/**` or `skills/**`.
- **Security switches stay in the form** and can never be bypassed by `!` rules:
  - **직접 만든 확장도 복사** (`syncLocalExtensions`, follower, off by default): copying unreviewed extension code and `~/.agents/extensions`.
  - **API 키·토큰도 가져오기** (`syncSecrets`, follower, off) + **비밀값 내보내기 허용** (`shareSecrets`, primary, off): model API keys, extension secrets and separately authorized MCP credentials.
  - `NEVER_SYNCED` (see "What it syncs"), rows keyed with `:`, and `server-sync` itself are always excluded.
- **Backwards compatibility**: servers upgraded from pre-0.19 with legacy box settings (`syncApp`, `syncMcpServers`, `syncExtensions`, `syncAgent`, `syncProviders`) keep working seamlessly until `syncignore` is saved, at which point `syncignore` becomes the sole source of truth and obsolete keys are removed.

**Extensions (`extensions/<id>`).** The primary lists its extensions and versions; the follower installs each one it lacks (or has at
another version) from the marketplace's pinned git source through its own `POST /server-extensions/install`. One not in
the marketplace at that version (made by hand, or a newer local build) is shown on the page and skipped, unless
**직접 만든 확장도 복사** is checked: then its files come from the primary as they are (text files, no `node_modules`,
without its `settings.json`/`settings.at`, which stay this server's own), are swapped in whole and loaded with
`POST /server-extensions/reload`. The same security switch covers `~/.agents/extensions` (`agent-extensions/*`). That code runs inside this server
unreviewed: check it only for a primary you trust. This extension is never installed, updated or removed this way, and an
extension only on the follower stays.

Client extensions (`extensions/<id>/client`) match the apps' extension list and on/off states (`PUT /client-settings/:key`, merging around locally excluded ids so open apps reload them)
and extension settings (`extensions/<id>/settings`) copy each extension's stored settings (`GET /extensions/settings`) through this server's own
`PUT /extensions/:id/settings`. Environment variables (`PIPAYA_FLAG_*`) are process environment, not settings: they are
not synced. This extension's own settings are never copied.

**Skills, subagents, AGENTS.md**: each skill folder on the primary is made identical here (text files up to 512 KB, 200 files
and 2 MB per skill; files it lacks are removed from that folder unless excluded by local `syncignore`); helper roles and AGENTS.md are made identical. A skill
or role only here, and a symlinked skill folder, stay.

**Model Instructions / 모델별 지침**

Both servers need a Server Sync extension that supports model instructions. Only regular UTF-8 `.md` files directly under `~/.agents/models/` sync, by filename, as assets. Project `<directory>/.agents/models/` files never become global. The extension copies text without evaluating rules or checking which models are installed. Applying the instructions requires a compatible Pipaya app. Keep secrets out of these files.

Use `models/deepseek.md` in `syncignore` to exclude one file or `models/**` to exclude all. To share only one file, put `!models/deepseek.md` after `models/**`. Both servers must allow the file. Use `/` even on Windows. Existing rules are not rewritten for this feature. Normal asset limits, backups, conflict handling and tracked deletions apply. Use portable filenames (up to 100 characters including `.md`, starting with an ASCII letter or digit, then ASCII letters, digits, spaces, `.`, `_` or `-`). Hidden files, Windows device names, links and subdirectories are excluded.

양쪽 서버에 모델별 지침을 지원하는 Server Sync가 필요합니다. `~/.agents/models/` 바로 아래의 UTF-8 일반 `.md` 파일만 파일별로 동기화합니다. 프로젝트의 `<directory>/.agents/models/` 파일은 전역 지침으로 동기화하지 않습니다. 확장은 모델 설치 여부나 지침 조건을 판단하지 않고 텍스트를 복사합니다. 지침을 적용하려면 이 기능을 지원하는 Pipaya가 필요합니다. 파일에 비밀값을 넣지 마세요.

`syncignore`에 `models/deepseek.md`를 쓰면 해당 파일만, `models/**`를 쓰면 전체를 제외합니다. 하나만 공유하려면 `models/**` 다음 줄에 `!models/deepseek.md`를 쓰세요. 양쪽 모두 허용해야 하며 Windows에서도 `/`를 씁니다. 이 기능 때문에 기존 규칙을 다시 쓰지 않습니다. 일반 에셋과 동일한 크기 제한·백업·충돌 처리·추적 파일 삭제 정책이 적용됩니다. 파일명은 `.md` 포함 100자 이내로 영문자나 숫자로 시작하고 영문자·숫자·공백·`.`·`_`·`-`만 사용하세요. 숨김 파일, Windows 장치 예약어, 링크, 하위 폴더는 제외합니다.

**Assets (0.22.0 on both servers)**: global templates, packaged roles, icons and skill images (PNG, JPEG, GIF, WebP) sync by file. Icons are PNG up to 512×512 and 64 KiB. Other assets are limited to 512 KiB each, 1,000 files and 8 MiB total. Tracked deletions are mirrored; the first sync keeps follower-only files. Asset changes are backed up. Favorites use `/client-settings`; referenced logo bytes are read from `model_icons` and uploaded through `POST /configuration/icons` before the provider is saved.

**Providers (`providers/<id>`)**: each custom provider's address, API type and model list, through `PUT /configuration/providers/:id`.

Paths sent by a peer are checked part by part (no `..`, no hidden files) and can only land inside the folder they
belong to.

## Voice credentials and portable JSON (opt-in)

Enter the final server URL; peer requests do not follow redirects. Pairing, disconnecting, or changing role or address resets the recipient list and disables portable file sharing. Review these permissions after any change.

These use a separate, **primary → follower only** channel. Update both extensions first. The follower also needs the pipaya server with `GET /voice` → `canFillCredential: true` to import a voice key. Older servers still sync public settings; they never fall back to replacing a key. A matching settings hash or `connectionChecked: null` does not tell you whether the microphone can transcribe.

1. Use a trusted pairing made with a connection code, not a pasted admin token. On the primary, select the intended paired followers under **Allowed voice and file recipients** (`portableDevices`) and save. Check the displayed ID when names overlap. The picker requests IDs and names only on expansion, from the selected primary as an administrator; nothing is sent to other clients through the status panel. The standard editor uses comma-separated 16-character lowercase device IDs. Empty or malformed lists deny all. This list is independent of session management, auto discovery, old provider/extension/MCP grants and app instance IDs. Re-pairing needs a new ID. All listed devices can ask for every permitted export; trust the remote software. Never paste a token or a key into rules or an agent prompt. Protect the server link with HTTPS or Tailscale (numeric 100.64/10 address; loopback also works for local server tests); do not expose it to the public network.
2. For voice, enable **Allow secrets to leave** on the primary and **Also pull API keys and tokens** on the follower. Keep `secrets/**` excluded and append only the needed exact line on **both** servers, after broader rules. Keep `settings/voice_input` eligible. Both sides must resolve the same endpoint, including path and realtime model query. Use HTTPS/WSS or numeric Tailscale HTTP/WS. Local addresses, embedded credentials and non-model queries are refused. The primary key must be pinned to this origin.
3. For files, turn on **Sync portable files** on both servers and add matching rules below a literal scope. This does not require the secret switches. For example, choose only the relevant lines below:

```gitignore
!secrets/voice/file
!secrets/voice/realtime
!files/portable/preferences/**
!files/extension-data/my-extension/portable/colors.json
```

`files/` denotes the pipaya data folder. Only non-secret JSON objects or arrays placed intentionally in `portable/<scope>/` or `extension-data/<id>/portable/` can travel. The extension's settings must also be eligible for the second form. Use lowercase letters, digits, `_` and `-` in names; start with a letter or digit. No broad `!files/**`, hidden files, links, executable formats, session stores, DBs, tokens, server-sync data or arbitrary paths. Ineligible names (including `settings.json`, `config.json`, `package.json` and names containing `session` or `token`) are skipped before content diagnostics. Up to 32 scopes, 1,000 entries inspected, 100 files, 64 KiB per file and 1 MiB per batch. JSON is re-encoded, not byte-for-byte replicated. Secret-like fields, URLs and opaque strings are screened; **this cannot recognize every secret**. Treat those directories as public preferences, never an archive, instruction source or executable configuration. Protect the local data directory from untrusted writers.

`server_sync_rules inspect` shows local eligibility and the state of each voice slot, not a working-key guarantee. `server_sync compare` / `diagnose` on a follower compare file metadata without pulling content or credentials. `status.portable` reports the last regular pull, including denied devices, missing or occupied slots, old servers and file conflicts. `repair` is not a key import. During normal sync the primary only fills empty voice slots; it never rotates or removes local keys. The app checks the endpoint and slot atomically. Test the connection locally after import. Disabling a rule stops future transfers, not copies already received. Existing portable files are updated only from a matching baseline, with a private before-image and restore support. Local differences are conflicts; no file is pushed or pruned. A newly created file is not automatically removed by restore.

**한국어 요약** — 양쪽 Server Sync를 업데이트하고, 기준 서버의 **음성 키·파일 수신 허용 기기**에 페어링한 서버의 기기 ID만 지정하세요. 위 예시 중 필요한 규칙만 양쪽에 추가합니다. 음성 키는 양쪽 비밀값 스위치, 일치하는 변환 주소, `canFillCredential` 지원 팔로워가 필요합니다. 기존 키를 덮어쓰지 않으며 연결 검사는 각 서버에서 따로 합니다. 파일은 양쪽 **공유 파일 동기화**를 켰을 때 전용 폴더의 공개용 JSON만 기준 서버에서 가져옵니다. 자동으로 비밀을 모두 식별할 수는 없으니 민감한 데이터는 넣지 마세요. 로컬 변경은 충돌로 남기고 삭제는 전파하지 않습니다. `server_sync`의 `status`에서 `portable`을 확인하세요.

## Secrets

Tokens and keys are not copied by default. Both rule files must allow the specific `secrets/` path on their respective servers, and both switches must be on:

- the **primary** turns on 비밀값 내보내기 허용 (otherwise it sends none, whatever the follower asks);
- the **follower** turns on API 키·토큰도 가져오기.

**HTTP MCP credentials (0.24.0).** Leave `secrets/**` excluded. Append `!secrets/mcp/docs` on both servers for one exact name, or turn on **MCP 비밀값 패턴 허용 (Allow MCP credential patterns)** (`allowMcpSecretPatterns`, off by default) on **both** servers in addition to the switches above and append rules such as:

```gitignore
!secrets/mcp/**
secrets/mcp/private-*
mcp/local-*
```

The first line also covers future servers. Narrow it to `!secrets/mcp/team-?` or `!secrets/mcp/team-*` as needed. The last matching rule on each server wins, including UI overrides. A broad `!secrets/**` never authorizes MCP credentials (but can enable other secrets). Excluding `mcp/<name>` also blocks its credentials. `server_sync_rules inspect` shows local eligibility, not peer consent. **Upgrade note:** unreadable rule files, parse warnings and exceeding the combined rule limit now block all credential and portable file sharing until fixed. Editing rules, pairing and restoring require an administrator; paired clients can still trigger a sync. For a stale search-only allowlist, preview `migrate_mcp` before deciding whether to apply it; upgrades do not clear custom rules.

Pattern requests bind concrete local names to fingerprints of their exact public URLs. New entries normally receive public settings first and missing credentials on the next sync. A name-only request from an older follower can only receive explicitly named secrets. Headers and environment values never push back, rotate or delete through this feature. Disabling sharing stops future transfers; it does not erase previous copies. **Trust every paired device**: a client can construct its own request, including a URL fingerprint. This protocol checks agreement between sync instances, not the integrity of remote software. Use HTTPS or a trusted private network.

For other allowed paths, sync carries the model API keys (credentials of type `api_key`, set on the follower through its own
`PUT /providers/:id/credential`) and the secret-looking keys of each extension's settings file (`token`, `secret`,
`password`, `apiKey`, …). **A value this server already has is never replaced**, so a key typed here wins. A login
(`oauth`) is tied to the server it was made on and is never copied. Voice keys do not use this provider mechanism.

A client extension's secrets (a field marked `secret`, such as Quota Monitor's management key) are kept on the server
since pipaya 0.9.5, so they come over like the others. An app from before that kept them on the device only: such a value
reaches the primary once that device opens an updated app. Until then the page lists the extensions that are switched on
but lack a required secret, and the values to type in once. Everything else about them (address, language) is matched.

## What it reads, runs and sends

It works through the server's own API (`pi.api.request` and `pi.server.info`, app 0.9.4+): the same routes, checks,
reloads and events as the app's own screens, as the admin and in-process, with no token or address of its own. Each
item below names the route.

| What | Read through | Saved through |
|---|---|---|
| `default_model` | the `settings` table (see below) | `PUT /configuration/defaults` (`null` removes it) |
| `default_workdir` | 〃 | `PUT /configuration/workdir` `{path}` (`null` removes it) |
| `system_model`, `image_model` | 〃 | `PUT /system-model`, `PUT /image-model` `{model}` |
| `compaction`, `retention` | 〃 | `PUT /compaction`, `PUT /retention` |
| `mcp_servers` | 〃 | `PUT /mcp` `{servers}` |
| `disabled_tools` | 〃 | `PUT /configuration/tools` `{disabled}` |
| `delegate_policy` | 〃 | `PUT /configuration/delegate` |
| `disabled_subagents` | 〃 | `PUT /configuration/subagents/:name/enabled` `{scope, enabled}`, one per role |
| `voice_input` | 〃 | `PUT /voice` `{settings}` (never a key; a missing row gets the route's defaults) |
| Empty voice slot | `GET /voice`, bound credential on primary only | Admin `POST /voice/credential` with exact resolved endpoint; conflict if occupied or moved |
| `fallback_model`, `guard` | 〃 | `PUT /fallback-model`, `PUT /guard` |
| `model_roles` | 〃 | `PUT /model-roles` `{roles}` (`{}` removes it) |
| `default_system_prompt` | 〃 | `PUT /configuration/system-prompt` `{prompt}` (`null` removes it) |
| `schedule_history_days` | 〃 | `PUT /schedules/settings` `{historyDays}` |
| `acp_failover`, `acp_compaction` | 〃 | `PUT /acp/failover`, `PUT /acp/compaction` |
| `skills` (on/off), any other row | 〃 | **written to the table directly** (see below); so is a row above on an app too old for its route (404) |
| Extension settings | `GET /extensions/settings` | `PUT /extensions/:id/settings` |
| Installed server extensions | `GET /server-extensions` | `POST /server-extensions/install`, `POST /server-extensions/reload` |
| The apps' extension list and on/off | `GET /client-settings/:key` | `PUT /client-settings/:key` |
| Model connections | `GET /configuration` (`providers`) | `PUT /configuration/providers/:id` |
| Model API keys | the `credentials` table (see below); which ones exist: `GET /providers` | `PUT /providers/:id/credential` |
| Connection code, address | `POST /pairing`, `pi.server.info().urls` (a Tailscale address first) | |
| `~/.agents/{skills,subagents,models,AGENTS.md}`, `~/.agents/extensions`, an unlisted extension's code | the files themselves | the files themselves |

A route checks what it is given. A value this server's route refuses (a model it does not have, a folder outside its
workspace) is not written: this server keeps its own value, the page says which item and why, and the next sync tries
again. A route that cannot remove its row (`/system-model`, `/image-model`, `/compaction`, `/retention`, `/mcp`,
`/configuration/tools`) is given its default instead, which is what a missing row means. A route that stores a value a
little differently (`/compaction` fills in its threshold, `/configuration/delegate` its role policy) is not a change: each
side's hash is kept as that side stores it.

**What it still reads or writes past the API**, and why:

- **The `settings` table, read** (`PIPAYA_DB`, or `<PIPAYA_DATA_DIR|~/.pipaya>/pipaya.db`): the routes answer the value
  in effect (defaults filled in, a model that is gone left out), not the row as stored; mirroring rows needs what is
  stored, and a missing row has to stay missing. Read-only.
- **`skills`, `delegate_policy` removal and keys added in `keys`, written to the table**: the app has no route that takes
  the whole skill on/off map (only one skill at a time, and only skills found on disk), none that removes the delegate
  policy, and none for an arbitrary key. A helper role switched off that this server does not have yet has no switch
  either: then `disabled_subagents` is written as a whole. Nothing reloads or hears about such a write.
- **`credentials`, read** (only with the secrets option on both sides): no route hands a stored key back, by design.

**An older server (0.9.3 and before) has no `pi.api`.** It is then reached the old way, all of it in one place in
`index.ts` (`legacy`): its own HTTP API at `PIPAYA_HOST`/`PIPAYA_PORT` with the admin token (`PIPAYA_TOKEN`, else the
data folder's `token` file), its address from the machine's first Tailscale/LAN address, extension settings and
installs read from `<dataDir>/extensions`, and `client_settings`/`custom_providers` read from the database. Settings rows
are then written to the table directly, as before 0.16.0.

- **Network**: the follower talks to exactly one URL, the `remoteUrl` you configure: `POST /pairing/redeem` once to trade
  the code for a token, then `POST /server-extensions/server-sync/methods/snapshot` with that token (and its own id, name, address and
  interval, for the primary's list of followers), and
  `.../methods/push` with its own changes. It reads the marketplace index (`raw.githubusercontent.com/dohwi/pipaya-marketplace`)
  to find an extension's pinned source. Nothing else is sent anywhere.
- The device token is stored in the extension's own data folder (`extension-data/server-sync/peer.json`, mode 0600), not
  in its settings: the app's form saves only the fields it shows, so a token kept there was wiped by the next save. It is
  never logged and never appears in the status below. A token an older version kept in the settings moves there on load.

## Roles

- **primary** — keeps its own settings, serves them to the peer. It never writes anything and never polls.
- **follower** — polls the primary every `intervalSeconds` (minimum 15) and applies what it sees: rows are overwritten, rows the primary lacks are deleted. Its own conflicting edits do not survive. A failed pull is logged and retried with a growing wait (2× per miss, at most 8 intervals), so a primary that is down is not hammered.

Both sides install this same extension; only the role differs. The follower holds a **device token** it redeemed from the primary's pairing code — revocable on the primary, never its admin token. The primary's Devices tab lists it under **기준 서버에 보일 이름**, or `Server Sync · <host> (<address>)` when that is empty.

## Setup

1. Install the extension on both servers (Settings → Extensions → Marketplace, or `dohwi/pipaya-extensions`, folder `server-sync`).
2. **Primary** (`기준 서버`): choose Devices → Copy connection link. The link works once within two minutes.
3. **Follower** (`팔로워`): paste the link into **Connection link** (`연결 링크`) and save. If you instead use
   `POST .../methods/code`, enter its code in the same field and its address in **Primary server address** (`기준 서버 주소`). The
   follower redeems the code at `POST /pairing/redeem` and stores the **device token** it gets back — revocable on the
   primary (`DELETE /devices/tokens/:id`), never the primary's admin token. The code is cleared once used.
   A code the primary turns down (wrong, expired or already used) is tried
   once and reported on the page; paste a new link to try again.
4. The first pull follows the redeemed code at once; `POST /server-extensions/server-sync/methods/sync` forces one
   any time and returns what changed.

The connection fields appear only for a **follower**. The app's link (Devices tab → [연결 링크 복사], app 0.8.7+; or Add phone → [링크 복사])
(`pipaya://connect?u=…&c=…` or `pipaya-canary://connect?u=…&c=…`) carries the address. Leave the address field
empty or match it to the link, including the port. A mismatch stops redemption, not an existing sync.
The **Peer sessions** line reports the relay separately from settings sync. Listening alone does not mean a follower
is online. After pairing, enable peer access on both servers if wanted; a new pairing resets that consent.

### The page (app 0.8.8+)

Above the form, **현재 상태** is drawn by the extension (`pi.ui.setPanel`), not stored in its settings:

- **Primary**: a `기준 서버` badge, this server's address, **연결된 팔로워** (each follower that pulled from it: its
  name, address and when it last synced, `연락 없음` once it missed three pulls; forgotten after 30 days of silence)
  and where to get a link for a follower. A follower is listed after its first pull with server-sync 0.17.0 or later:
  with each `snapshot` it sends a random id of its own (`extension-data/server-sync/follower-id`), the name it gave the
  primary, its address and its interval — never its token. The primary keeps them in `extension-data/server-sync/followers.json`.
- **Follower**: `연결됨` / `연결 중` / `연결 실패` / `연결 안 됨` with when it last checked; the primary's address, how many
  items the last pull changed and when the next one runs; what it pulled; the last error, if any; and two buttons:
  **지금 동기화** (pull now) and **연결 해제** (forget the address and the token; revoke the token on the primary's
  Devices tab too).

It refreshes after every pull and every 30 seconds. On an app older than 0.8.8 (no `pi.ui`) there is no page: the
extension still works, and `POST .../methods/status` reports the same state. A `statusText` field left by an older
version is removed from the settings on load.

## Automatic backups and restore

Before either side overwrites any settings row, extension settings, app extension list/states, skill folder, helper
role, `AGENTS.md`, or model connection (during a `pull`, a `push` from a follower, or a `restore`), the previous state
of the items that actually changed is saved to `extension-data/server-sync/backups/<id>.json` (`0600`).

- No-op polls create no backup.
- At most 20 backups are kept per server (older ones are rotated out).
- Credentials (API keys, tokens, secrets), MCP header/env values, this machine's own MCP servers and other
  machine-bound values are never written into backup files and stay intact on restore. Restore merges into the current
  state like a pull (older backups are projected the same way first); a skill added by a sync loses only its synced files.
- Both pages show a **백업 복원 (N)** button in the action bar once backups exist. Opening it shows a dated backup
  selector, a live before/after diff table, and an option to pause sync (`paused: true`) upon approval so restored
  settings are not overwritten on the next sync.

## Tests

`bun test` in this folder. `api.test.ts` drives a server with `pi.api` (each side's routes stood in for); the other files
a server without it (the old way). `server.test.ts` starts two real servers, each its own process, and runs only with a
pipaya checkout: `PIPAYA_APP=/path/to/pipaya/server bun test`.

## Methods and agent tools

The `server_sync` agent tool accepts `action: "status" | "compare" | "diagnose" | "repair" | "sync" | "history"`.
Use it on the follower for a live comparison; the primary cannot initiate a connection back to a follower.
`sync` is the normal **bidirectional** operation, including deletion propagation. It is not a repair.

- `compare` — compare live portable values by path, not the last sync timestamp. `items` contains `primaryHash`, `followerHash`, `reason` (`same`, `different`, `missing` on the follower, `local-only`, `ignored`, `conflict`, `auth-required`) and `repairable`. Missing or excluded hashes are `null`. Authentication checks indicate missing fields, not whether a credential works.
- `diagnose` — also compare each local MCP PNG with the bytes published under its `mcp:<name>` key by `GET /tool-icons?scope=server` on each server.
- `repair` — preview by default. Review `planned`, then pass `apply: true` and optionally `paths: ["icons/mcp/search.png"]`. All three actions accept exact `paths`. Repair rechecks the live state, requires a primary reporting its role, saves a local backup before writing, and never pushes, prunes, installs, transfers secrets or falls back to direct database writes. Untracked differences and follower edits require review. Existing bidirectional schedules remain unchanged.
- `history` — recent operations since load and retained backup summaries (not their contents).


- `portable` — paired-device-only private export. Version 1, `index` lists scoped file hashes, `pull` requires matching public bindings. No uploads. Never use as a diagnostics or agent endpoint.
- `snapshot` — the primary's side: `{ keys, settings, ignoredMcp?, extensions?, environment?, push, peerReady? }`. `peerReady: true` tells the authenticated follower it can try polling; it is not a credential.
- `code` — the primary's side: `{ url, code }`, a fresh pairing code for this server.
- `connect` — the follower's side: `{ url, code }` (or `{ url, token }`) connects and pulls once, returning the status.
- `sync` — one pull now (follower only): `{ applied, ...status }`.
- `status` — `{ role, url, intervalSeconds, keys, syncExtensions, rulesFile, lastSyncAt, lastApplied, lastError, status, peer }`, so the health of sync and peer discovery can be checked separately.
- `rules` — `{ content?, paths? }` inspects `syncignore` (or dry-runs `content`) against discovered items on this server, returning `{ file, exists, role, content, warnings, gates, items, syncedCount, ignoredCount, tested? }`.
- `setRules` (admin) — `{ content }` saves `extension-data/server-sync/syncignore` and returns the updated inspection.
- `backups` — `{ backups: { id, at, reason, summary }[] }`, newest first.
- `restore` — `{ id? }` restores the given backup (or the latest one when omitted) and returns `{ id, restored }`.
- Agent tool `server_sync_rules` — lets an AI agent `inspect`, `set`, `add`, `remove`, `reset`, or `test` this server's `syncignore` rules without ever touching `settings.json` or secrets.
  - `migrate_mcp` previews removing a single adjacent `mcp/*`, `!mcp/search` pair from a follower's server file. **Do not apply if search-only was intentional.** Review local eligibility changes and remember that portable peer-only and future MCPs may also sync in both directions. Other rules and the UI file stay intact.
  - `migrate_subagents` moves local `<name>.md` and its optional `<name>.png` to `<name>/SUBAGENT.md` and `<name>/icon.png`. Byte-identical duplicates keep the folder copy; differing files, unsafe paths or case collisions block the batch. Unpaired PNGs and other folder assets stay untouched. Coordinate all peers to avoid recreating old files.
  - Both are local dry runs unless repeated with `apply` set to the returned `previewId` after explicit approval. Changed inputs require a fresh preview. Before changing originals, the tool saves them and a manifest in a private `migration-*` folder in extension data (separate from sync history). On an I/O failure check for partial changes against that backup; never overwrite a subsequently edited file.

The follower also emits an ephemeral `synced` event (`{ keys, at }`) to connected clients whenever a pull changed something.
