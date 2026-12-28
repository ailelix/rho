# Configuration Guide
Start from `example.toml`, configure one or more platforms under `[platforms.<name>]`, and set your roles

Secrets go in `.env` in the same directory as the config file, for example `DISCORD_BOT_TOKEN=...`, `QQ_APP_SECRET=...`, and your model provider's key (`OPENROUTER_API_KEY=...`, etc.). QQ's AppSecret is resolved only from the variable named by `app_secret_env`; a literal `app_secret` in TOML is refused.

The `[general]` section holds:

- `timezone`: an IANA zone (default: the system's)
- `data_dir`: where rho keeps `rho.db`, `agent/`, `sessions/` and `logs/` (default `$XDG_DATA_HOME/rho/data`, i.e. `~/.local/share/rho/data`).
- `work_dir`: the agent's workspace, with received files in `inbox/` (default `$XDG_DATA_HOME/rho/workspace`).

`~` expands to your home directory, and relative paths resolve against the config file's directory.

## Providers and models

- `[providers.<id>]` with an id pi knows (e.g. `openrouter`) changes that provider, such as its `base_url`
- You can override model metadata within `[models."<provider>/<model>"]` (e.g. `context_window`, `vision`)
- `[providers.<id>]` with a new id adds a custom provider; it needs `api` and `base_url`. List every model you want to use under `[models."<provider>/<model>"]` as well
- You can also define a fallback chain for each role
- `roles.default` must name models (`provider/model`), in its fallback chain too; other roles can reuse one with `"@name"`

## Web search

- `web_search(query, max_results?)` searches using the single provider in `[search] provider`: `brave`, `searxng`, `tavily`, `exa`, `duckduckgo`, or `off`
  - `duckduckgo` needs no key and runs locally
  - `brave`, `tavily` and `exa` read their API key from `.env` (defaulting `api_key_env` to `BRAVE_API_KEY`, `TAVILY_API_KEY` or `EXA_API_KEY`)
  - `searxng` takes `base_url = "http://..."` (with JSON search output enabled on the instance)
- `web_fetch(url, max_chars?)` fetches any `http://` or `https://` page (including loopback and private addresses)

## Speech

`[speech.stt]` transcribes incoming voice messages (Telegram, Discord, Matrix, QQ) and registers the `transcribe` tool for other audio and video files; `[speech.tts]` registers the `speak` tool. Neither tool is given to subagents, upkeep, or A2A peers. A missing section or `enabled = false` turns that direction off.

```toml
[speech.stt]
enabled         = true                 # default true when the section exists
provider        = "openai"             # "openai" (OpenAI-compatible) or "elevenlabs"
base_url        = "http://nas:8000/v1" # openai: required; elevenlabs: https://api.elevenlabs.io
model           = "whisper-large-v3"   # openai: required; elevenlabs: "scribe_v2"
language        = "zh"                 # optional
api_key_env     = "STT_API_KEY"        # openai: optional; elevenlabs: ELEVENLABS_API_KEY
timeout_seconds = 60

[speech.tts]
enabled         = true
provider        = "openai"
base_url        = "http://nas:8791/v1"
model           = "indextts-2"         # elevenlabs: "eleven_multilingual_v2"
voice           = "felix"              # openai default: "alloy"; elevenlabs: voice_id (required)
extra           = { emo_text = "平静" } # merged into the JSON body (fixed fields still win)
api_key_env     = "TTS_API_KEY"
timeout_seconds = 120
max_chars       = 2000
```

## ACP agents

rho can drive external [Agent Client Protocol](https://agentclientprotocol.com) agents as subagents. Each one is a child process rho launches lazily and speaks JSON-RPC to over stdio:

```toml
[acp.agents.claude]
command = "claude-code-acp"
args    = ["--acp"]
cwd     = "~/projects/my-app"   # optional; defaults to the workspace
[acp.agents.claude.env]
ANTHROPIC_API_KEY = "${ANTHROPIC_API_KEY}"
```

- The model calls `subagent(task, role: "acp:claude")`; background runs, `subagent_send`, `/stop` and the subagent list work as for any other subagent.
- `${VAR}` in `env` reads `.env` (or the process environment); an unset variable is a config error.
- One child process and one ACP session live as long as the subagent; rho kills the process when the subagent is disposed or rho stops.
- ACP permission requests go through rho's approval service, with the tool call's title/kind/content as the prompt. ACP file reads/writes and terminal commands are checked like rho's own tools: reads stay inside the workspace, writes outside it ask, protected files always ask, and terminal commands go through shell analysis.

## A2A client

```toml
[a2a.agents.research]
url   = "https://agent.example.com"   # Agent Card URL or base URL
token = "${A2A_TOKEN}"                # optional Bearer token
```

The model calls `a2a_send(agent, message, contextId?)`. rho fetches and caches the remote Agent Card, sends `message/send`, polls `tasks/get` until the task is terminal (cancelling with `tasks/cancel` on a timeout or `/stop`), and returns the status text plus artifacts. It remembers the last `contextId` per agent, so follow-ups continue the conversation; pass `contextId` explicitly to switch. Outbound calls are classified as read-tier tool calls, so `[approval] ask`/`deny` rules for `a2a_send` apply.

## A2A platform (inbound)

```toml
[platforms.a2a]
enabled            = true
token_env          = "RHO_A2A_TOKEN"
name               = "rho"
description        = "rho's personal agent"
idle_offload_days  = 30
```

`[platforms.a2a]` makes rho an A2A agent: `GET /.well-known/agent-card.json` describes it and `POST /a2a` speaks the JSON-RPC binding (`message/send`, `tasks/get`, `tasks/cancel`). It mounts on the WebUI's HTTP server, so it needs `[web]`; without the token rho logs and skips it. The Agent Card is public; `/a2a` requires `Authorization: Bearer <token>`.

An A2A `contextId` is a place (`a2a:<contextId>`) whose session behaves like any attached session: `/session`, `/status`, the WebUI and resume see it. The sender is a peer, never the owner: its words never become owner messages, and risky calls are asked of the owner at a home channel (or the WebUI), labelled with the peer's request. Most commands stay available; install, skill/mcp removal, approvals, cron, resume, session except offload, and `/stop <id>` are refused. Peer sessions idle for `idle_offload_days` are offloaded (0 keeps them).

## Watches

A watch is the third cron entry kind, beside `task` and `job`; the agent's `cron_add` tool creates one with `kind = "watch"`, a gate, criteria and a place (the WebUI's Automations tab has the same form). The gate is either a fixed MCP call from `mcp.json`:

```json
{ "type": "mcp", "server": "mail", "tool": "search", "args": { "query": "from:bank", "limit": 20 } }
```

or a script under `<data_dir>/cron/scripts` (or an absolute path), run like a job with the same timeout and filtered environment:

```json
{ "type": "script", "script": "check-mail.sh" }
```

- `criteria` is your instruction for the watch, followed as written: which new items to tell you about and how ("only interview invites and rejections", "relay everything to me"); `role` picks the triage model (default `smol`).
- A watch is never silent. Omit `place` in `cron_add` to use the home channel of the platform you are in; the WebUI requires a place.
- Creating one runs the gate once and marks every current item seen, so only later changes can notify.
- A script gate is "runs a script on a schedule" for approval, so creating or changing it is once-only, exactly like a job.
- Gate failures notify once on the way down and once on recovery. Triage runs with no tools; the gate output and item text are untrusted data, never owner words.
- An MCP gate cannot sign in: a server that needs OAuth (no header or env authentication) cannot be a watch gate yet, and the check fails with "this MCP server needs OAuth sign-in, which watch gates do not support yet". Servers authenticated by `headers` or `env` in `mcp.json` work.

## Platforms

Every messaging platform lives under `[platforms.<name>]` (`discord`, `telegram`, `slack`, `matrix`, `qq`)

Common rules across all platforms:

- **Owner only:** only messages from `owner_id` are acted on; messages from anyone else are ignored. QQ scopes identities by chat kind: `owner_id` is the C2C `user_openid`, while `group_owner_ids` accepts group `member_openid` values (`owner_id` is also accepted there).
- **Places:** a direct chat handles every message; a group chat handles only mentions unless listed in `channels` / `chats` / `rooms` / `groups`. Threads and forum topics are places of their own.
- **Home channel:** `home_channel` (`"dm"` or a channel, chat, room ID, or QQ group openid) is where rho posts messages on its own

### Discord (`[platforms.discord]`)

In the [Discord developer portal](https://discord.com/developers/applications):

1. Create an application and a bot; copy the token into `.env` as `DISCORD_BOT_TOKEN`
2. Enable the **Message Content** privileged intent
3. Invite it with the scopes `bot` and `applications.commands`, and the permissions View Channels, Send Messages, Read Message History, Add Reactions, Attach Files

Only messages from `platforms.discord.owner_id` (digits) are heard. Guild channels require an `@mention` unless they are listed in `platforms.discord.channels`. `platforms.discord.home_channel` is `"dm"` or a channel ID.

### Telegram (`[platforms.telegram]`)

1. Message `@BotFather` (`/newbot`) to create a bot and store its token in `.env` as `TELEGRAM_BOT_TOKEN`
2. Message `@userinfobot` to find your numeric `owner_id`
3. Open your bot in Telegram and send `/start` once so rho can message you first (required for `home_channel = "dm"` and cron posts)

### Slack (`[platforms.slack]`)

rho connects to one Slack workspace via **Socket Mode**

1. Run `rho setup platform` (or open **Settings → Platforms → Slack → Show app manifest** in the WebUI) to copy the app manifest JSON
2. At [api.slack.com/apps](https://api.slack.com/apps), choose **Create New App → From a manifest**, paste it, and **Install to Workspace**
3. Under **Basic Information → App-Level Tokens**, create a token with scope `connections:write` (`xapp-…`) and save it as `SLACK_APP_TOKEN`
4. Under **OAuth & Permissions**, copy the Bot User OAuth Token (`xoxb-…`) and save it as `SLACK_BOT_TOKEN`
5. Set `owner_id` to your Slack member ID (Profile → `⋯` → Copy member ID, starting with `U` or `W`)

Invite the bot to any channel you list in `platforms.slack.channels` or set as `home_channel`. Slash commands use `/rho <command> [args]` (for example `/rho new`, `/rho session list`, `/rho model`)

> Existing Slack apps must be reinstalled to your workspace after updating the manifest scopes (for example `channels:read` and `groups:read`) so the new permissions take effect.

### Matrix (`[platforms.matrix]`)

rho connects via `/sync` long polling and currently supports **unencrypted rooms only**:

1. Create a bot account on your `homeserver` (e.g. `https://matrix.org` or your own Synapse/Conduit instance)
2. In `rho setup`, either paste an access token or log in once with the bot's username and password (the password is never saved; the token goes to `.env` as `MATRIX_ACCESS_TOKEN` and the device ID is kept in `<data_dir>/matrix/state.json`)
3. Set `owner_id` to your MXID (`@you:server`)

rho joins rooms only on invites from `owner_id` and declines other invites

### QQ (`[platforms.qq]`)

rho supports the **official QQ Bot platform's C2C chats and QQ groups over WebSocket**. It does not connect to QQ channels/guilds, and WebSocket needs no public callback URL.

1. In the [QQ open platform](https://q.qq.com/), create and configure an official bot, then copy its **AppID** and **AppSecret** from the app's management/development settings.
2. Put the secret in `.env` as `QQ_APP_SECRET=...` (or your custom variable), never in TOML. Set `app_id` and `app_secret_env` under `[platforms.qq]`.
3. Enable the C2C and group message events your bot needs in the portal. Groups normally deliver `GROUP_AT_MESSAGE_CREATE`; receiving every unmentioned group message through `GROUP_MESSAGE_CREATE` requires QQ to grant that additional permission.
4. Leave `owner_id` out at first: QQ only reveals your openid once you message the bot. Without it rho connects but answers no one, and logs a warning saying so. Send the bot a C2C message and @ it from each group you want to use. rho's rate-limited `qq` diagnostics log ignored non-owner messages once per sender. The C2C diagnostic identifies the `user_openid` for `owner_id`; the group diagnostic identifies the `member_openid` for `group_owner_ids` and includes `group_openid=...` for `groups` or `home_channel`. They look like `ignored <C2C|group> message from non-owner <senderOpenID>` in rho's logs. Copy the `user_openid` into `owner_id` and restart rho.

```toml
[platforms.qq]
enabled         = true
app_id          = "102000000"
app_secret_env  = "QQ_APP_SECRET"
owner_id        = "C2C-user-openid"
group_owner_ids = ["group-member-openid"]
groups          = ["group-openid"]
home_channel    = "dm"
```

`groups` lists group openids answered without an @mention, but unmentioned messages still arrive only when QQ has granted the full `GROUP_MESSAGE_CREATE` event. Without it, @mention the bot. QQ group openids are used directly for `home_channel` (for example `"group-openid"`), without a place prefix such as `qq:group-`. `home_channel = "dm"` uses the owner's C2C chat.

C2C replies are sent as QQ markdown; group replies are plain text. Incoming C2C/group attachments are downloaded from QQ's URLs. Replies carry the incoming `msgId` as passive replies and are subject to QQ's **60-minute passive-reply window**. Cron, approvals, and other proactive/cross-place output use QQ's proactive send path and are subject to QQ's proactive-message quotas and delivery rules.

## WebUI (`[web]`)

rho serves a built-in WebUI (default `listen = "127.0.0.1:7300"`):

- `RHO_WEB_USER` and `RHO_WEB_PASSWORD` (in `.env`): login credentials for the WebUI. Required for any non-loopback `listen` address, and whenever `[web] hosts` or `[web] trusted_proxies` are set
- `trusted_lan`: CIDRs that bypass the login page when connecting directly
- `trusted_proxies`: reverse proxy IPs whose `X-Forwarded-*` / `Forwarded` headers are trusted
- `hosts`: allowed extra `Host` header values, such as a reverse proxy domain, or `localhost:<port>` when Docker maps the WebUI to a port other than the one in `listen`
- Restarting from the WebUI (`POST /api/system/restart`) normally spawns a detached replacement and exits; when `RHO_RESTART=exit` is set (as in the Docker image), it exits cleanly so the supervisor (`--restart unless-stopped`) restarts it
- **Webhook triggers (`POST /hook/<entry id>`):** served on the WebUI HTTP server when `[web]` and `[cron]` are enabled (so `[web]` off means no webhooks). The `Host` check applies, while cookie login and browser `Origin` checks are skipped in favour of the entry's own 32-byte token (`Authorization: Bearer <token>`, HTTP Basic password, or `?token=<token>`). Payloads must be valid UTF-8 up to 64 KB; up to 20 waiting triggers queue per entry (`429` beyond that, `409` when paused, `401` on any auth failure). TLS, public exposure, and rate limiting stay outside rho.

## Memory (`[memory]`)

```toml
[memory]
enabled              = true
memory_bytes         = 8192
user_bytes           = 4096
nudge_every_turns    = 20
nudge_every_minutes  = 0
idle_refresh_minutes = 5
note_bytes           = 2048
inject_max_notes     = 5
inject_max_bytes     = 4000
generic_share        = 0.1
```

- `enabled`: enables `MEMORY.md`, `USER.md`, linked notes under `memory/`, recall, `memory_search`, and nightly upkeep
- `memory_bytes` / `user_bytes`: UTF-8 byte caps for `MEMORY.md` and `USER.md`
- `nudge_every_turns` / `nudge_every_minutes`: reminder cadence to write durable facts (`0` disables that trigger)
- `idle_refresh_minutes`: refreshes a session's snapshot of the two files after being idle this long
- `note_bytes`: max UTF-8 byte size of a single note under `<data_dir>/agent/memory/<slug>.md`
- `inject_max_notes` / `inject_max_bytes`: per-message cap on how many matching notes and total bytes are attached on recall
- `generic_share`: float in `(0, 1]`; keywords appearing in at least 3 notes and more than this share of all notes are generic and will not trigger recall alone

## Approval

rho is **default-allow** with a four-layer priority pipeline: **Owner overrides → Built-in Guards → Allowlist → `approval` role → Owner**. Routine reads, edits, searches, MCP calls, inline scripts, and reading config/credential files (`config.toml`, `.env`, `auth.json`, `/proc/*/environ`) run immediately without prompting.

### Priority layers

1. **Owner overrides (`deny` / `ask`)**: `deny` rules block unconditionally; `ask` rules skip the `approval` role and prompt you directly (once/deny only).
2. **Critical guards**: catastrophic commands — recursive deletion of `/`, `~`, or an ancestor (including `--no-preserve-root`), fork bombs, and wiping/writing block devices (`mkfs*`, `shred`, `wipefs`, `blkdiscard`, `dd of=/dev/<disk>`, redirects/`tee` to `/dev/<disk>`) — **bypass the Allowlist** and go straight to the `approval` role (or you in `ask` mode), never offering "Always allow".
3. **Normal guards** (5 AST verb-aware categories):
   - Recursive / bulk deletion (`rm -r`, `find -delete`/`-exec rm`, `xargs rm`)
   - Destructive git (`git push -f`/`--force`/`--force-with-lease`, `git reset --hard`, `git clean -f` without `-n`)
   - System-level mutations (`shutdown`/`reboot`/`poweroff`/`halt`/`init 0|6`, `systemctl` stop/disable/mask/kill/restart/isolate/poweroff/reboot/halt, `service <name> stop|restart`, world-writable `chmod`, writes into `/etc/**` or `~/.ssh/**` via `write`/`edit` or bash)
   - Destructive database queries (`DROP`, `TRUNCATE`, or `DELETE FROM` without `WHERE` on `sqlite3`, `psql`, `mysql`, `mariadb`, `duckdb`, `clickhouse-client`, `sqlcmd`)
   - Process & container disruption (`kill`/`pkill`/`killall` except `kill -0`/`-l`, and `docker`/`podman`/`nerdctl` stop/kill/restart/rm/rmi/prune)
4. **Allowlist**: waives normal guards without calling a model:
   - Built-in safe exemptions: recursive deletes strictly inside `/tmp`, `$TMPDIR`, or `workspace` (with symlink-escape and dynamic-var checks); deleting concrete rebuildable directories (`node_modules`, `dist`, `build`, `.next`, `.cache`, `target`, `__pycache__`, `.venv`, `coverage`, etc.) outside system roots; destructive queries on `:memory:` or scratch/workspace `sqlite3`/`duckdb` databases; harmless probes (`kill -0`, `kill -l`, `git clean -n`).
   - Owner `allow` rules (`config.toml` + `rules.toml`), session grants, and cron `pre_grants`.

`[approval] mode` sets who decides guarded calls not waived by the allowlist:

- `auto` (default): the `approval` role decides (`roles.approval` falls back to `roles.default`). It approves when your messages (or cron prompt) authorize the action and target scope, denies catastrophic or unsolicited irreversible harm, and escalates to you when uncertain; `policy` is extra guidance for it
- `ask`: rho skips the `approval` role and asks you directly

You answer with the buttons on the prompt, or with `/approval` and `/deny`. "Always allow" saves narrow verb-aware rules (e.g. `Bash(systemctl restart nginx*)`, `Bash(rm -rf /var/cache/foo*)`) to `rules.toml` next to `config.toml`; ephemeral PIDs (`kill <pid>`), dynamic paths (`rm -rf $DIR`), and critical guards never offer "Always allow". A cron task asks you the way a conversation does: its prompt goes to the entry's place and to Activity, and it waits `cron_timeout_seconds` (12 hours by default).

```toml
[approval]
mode                 = "auto"
policy               = ""
timeout_seconds      = 300
cron_timeout_seconds = 43200
allow                = ["Bash(systemctl restart nginx*)"]  # waive normal guard
ask                  = []                                  # always ask owner directly
deny                 = ["Bash(rm -rf ~*)"]                 # never run
```

Before a `write` or `edit` changes a file, rho still silently keeps the previous bytes as an undo record under `<data_dir>/undo/`. Records are kept for 7 days, 200 MB in total, and none is taken for a file over 10 MB. The owner reverts a write with `/undo` (this session's latest), `/undo list` (recent records across sessions), `/undo <id>`, or `/undo <id> force` when the file changed since that write. The agent has no undo tool, and an A2A peer cannot use the command. Shell writes (`>`, `cp`, `sed -i`, …) are not covered by undo.

If an approval prompt times out in an attended run, rho treats the owner as away: the step is skipped rather than retried, later escalations in the same run are skipped without waiting, and the reply ends with a "Skipped, waiting for you" list. The next owner message ends that state.

> Approval catches common mistakes. It is not a sandbox
