# Franz's personal Slack assistant (v2 on mini)

This is the isolated implementation for [issue #308](https://github.com/hemsoft-dev/set-it-free-loop/issues/308)
and [issue #310](https://github.com/hemsoft-dev/set-it-free-loop/issues/310).
It replaces the retired Chief v1 Windows receiver with a simple Socket Mode
bridge on `mini`, modeled on Chief 2.0's Discord bridge.

The retired SFL reviewer, alpha, GitHub App, and old deployment remain frozen.
No Chief files, services, schedules, or routing are changed.

## How it runs

```text
Slack DM (D0CG9JDSVDG) ──Socket Mode──▶ bridge on mini (systemd) ──T3 MCP──▶ one T3 thread on mini
         ▲                                       │                                      │
         │                downloads DM files & reads linked permalinks                  │
         └──────────────────────── bridge posts the final reply ◀───────────────────────┘
```

| Part | Where |
| --- | --- |
| Bridge code | [bridge.mjs](bridge.mjs), [bridge-lib.mjs](bridge-lib.mjs), [slack.mjs](slack.mjs), [linked.mjs](linked.mjs), [store.mjs](store.mjs) |
| Standing instructions | [ASSISTANT.md](ASSISTANT.md) (seeded into the dedicated personal T3 thread when creating `slack-thread`) |
| Service | `personal-slack-bridge.service` (systemd user unit in [systemd/](systemd)) |
| Config (outside git) | `~/.config/personal-slack/slack.env`, `~/.config/personal-slack/slack-thread` |
| T3 sign-in | `~/.config/chief/t3-mcp.json` by default (auto-renewed daily by `chief-t3-mcp-renew.timer`; override with `T3_AUTH_FILE`) |
| State & attachments | `~/.local/state/personal-slack/bridge.json`, `~/.local/state/personal-slack/files/` |

## Admission and security boundaries

- **Verified Franz DM only.** On startup, `bridge.mjs` verifies workspace
  `T1KAG2BV5`, Franz `U2XMZDPJ7`, bot `U0B4SG9L6UX` (`B0B59QTAWPK`), app
  `A0B627TMM6U`, required bot scopes, and exact DM membership for `D0CG9JDSVDG`
  (any other `SLACK_DM_CHANNEL` is rejected). Other users, bots, groups,
  channels, edits, and hidden events are ignored.
- **Verified personal T3 destination.** Startup and `--doctor` verify that T3
  exposes `t3_thread_send`, `t3_thread_wait`, and `t3_thread_read`, and that
  `slack-thread` is a live, unarchived thread inside `T3_PROJECT_ID`. When
  creating the dedicated personal T3 thread, seed it with [ASSISTANT.md](ASSISTANT.md)
  before writing its ID to `~/.config/personal-slack/slack-thread`.
- **No tokens in T3.** Slack tokens live only in `~/.config/personal-slack/slack.env`
  (`0600`) and stay inside the bridge process. The T3 assistant never sees Slack
  tokens and never posts to Slack directly.
- **Safe attachment downloads.** Direct DM attachments (`file_share`) and linked
  Slack attachments are resolved via `files.info` and downloaded from
  `https://files.slack.com` with no redirects, a 25 MiB per-file limit, HTML
  login-page rejection, and image magic-byte verification into
  `~/.local/state/personal-slack/files/` (`0600`).
- **Read-only linked Slack permalinks.** Authored, non-quoted, non-code links to
  `https://relias-engineering.slack.com/archives/<channel>/p<ts>` are read
  through Franz's user token using bounded `conversations.history` and
  `conversations.replies` (up to 3 links, 7 pages of 15 messages, 100 messages,
  250 KB JSON per thread, and 10 linked files totaling at most 100 MiB). Linked
  text is JSON-escaped inside a per-message random nonce boundary, and the full
  linked JSON is saved locally so prompt compaction never drops the linked
  target or attachment paths. All replies stay in Franz's DM.

## Turn lifecycle and recovery

1. Admitted live DM events are deduplicated against durable watermarks/done
   history and saved into `state.inbox` before sending the Socket Mode
   `envelope_id` ACK. Corrupt `bridge.json` fails closed (exit 3) rather than
   resetting state.
2. When processing an event, the bridge adds an hourglass reaction
   (`hourglass_flowing_sand`), downloads direct attachments, reads any authored
   linked permalinks, and sends the formatted message to the verified personal
   T3 thread via `t3_thread_send` (`mode: "queue"`, `clientRequestId: "slack-<ts>"`).
3. Before waiting, the bridge atomically saves `pending: { ts, threadTs, threadId, runId, reply }`
   in `bridge.json`. If the service restarts mid-turn, it resumes waiting on
   that exact `threadId` and `runId` (following T3 continuation `runId`/`resultRun`)
   without sending a duplicate prompt.
4. Once the turn completes, the bridge reads the run's final `assistant_message`
   from newest pages via `earlierPosition` (`maxCharsPerItem: 20000`, following
   `textOffset` when truncated), saves the split reply parts into `state.pending.reply`,
   and posts each part to the original DM thread with `personal_slack_reply`
   metadata. On reconnect or restart after a partial or interrupted post, it
   reconciles already-posted parts by metadata before posting the rest, and only
   clears `state.pending` once delivery completes.
5. After downtime, Socket Mode `hello` paginates missed top-level DM messages
   and replies inside tracked DM threads from the last 6 hours (up to 10 pages
   each), oldest first. If any catch-up scan is incomplete, the bridge holds
   cursor advancement so omitted messages are not skipped on the next scan.

## Validation and installation

```bash
node --test personal-slack/test/*.test.mjs
python3 -m unittest discover -s reviewer/scripts -p test_check_v0_review.py
node personal-slack/bridge.mjs --doctor
bash personal-slack/install.sh
```

`slack.env` keys (`~/.config/personal-slack/slack.env`, `chmod 600`):

```text
SFL_APP_LEVEL_TOKEN=xapp-...
SFL_SLACK_BOT_USER_OAUTH_TOKEN=xoxb-...
SFL_SLACK_USER_OAUTH_TOKEN=xoxp-...
T3_PROJECT_ID=proj-...
```
