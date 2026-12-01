# rho

A personal agent gateway built on the pi SDK. One compiled executable; runs on Discord, Telegram, Slack, Matrix, the terminal (`rho tui`) and the WebUI chat.

## Install

Download the `rho` binary for your platform from the releases page and put it on your `PATH`, or build from source (needs Bun 1.4.4):

```bash
bun install
bun run build        # writes the executable to dist/
bun run build:all    # writes Linux x64 and arm64 binaries + dist/rho-linux-{x64,arm64}.tar.gz (each with rho and example.toml)
```

## Set up

```bash
rho setup            # asks, then writes config.toml and .env
rho setup <section>  # run one section: provider, platform, search, or mcp
rho setup --yes      # take every default and write without asking
```

The wizard walks four sections in order:

1. **Provider, model and roles:** the provider (a browser sign-in or an API key through pi's own login; optionally a custom endpoint, written as `[providers.<id>]`), then the `default` model, an optional fallback model for `default` from configured providers, the `smol` model (type to filter the list; a model that reasons asks its thinking level), and optionally the other roles. A failed login offers to try again, to use an API key, or to skip (rho serve then needs the key in `.env`);
2. **Platforms:** choose which messaging platforms to configure (Discord, Telegram, Slack, Matrix — already configured ones are pre-checked), then answer each platform's questions in order (Esc inside one platform skips only that platform; unchecking a configured platform asks before removing it). Token values are asked only when not already set in the environment or `.env` (Enter leaves them for later: `rho tui` runs without them, and `rho serve` refuses to start an enabled platform until its token is set). If your config still has a legacy top-level `[discord]` table, `rho setup` migrates it to `[platforms.discord]` automatically;
3. **Web search:** the `web_search` provider (`brave`, `searxng`, `tavily`, `exa`, `duckduckgo`, or `off`; defaults to the current provider or `duckduckgo`), plus its API key variable and secret in `.env` (for `brave`, `tavily`, `exa`) or `base_url` (for `searxng`);
4. **Custom MCP:** see the configured servers, add one as `name: command args` or `name: https://…`, pick which environment variables it needs (stored in `.env` through masked input if not already set, or reused), or remove one.

Pressing `Esc` at any question skips the section it is in, drops that section's answers so far, and leaves its part of the config untouched. `Ctrl+C` quits without writing anything (the one exception: a provider login that already succeeded keeps the credential pi saved). A first setup that skips section 1 ends normally; rho's own `roles.default is required` then says what is missing when it starts.

The time zone (`[general] timezone`, default: the system's), the approval mode (`[approval] mode`, default: `ask`) and the approval role's extra guidance (`[approval] policy`) are set in `config.toml` directly rather than in setup.

It only writes files, and it writes them whole: `config.toml`, `.env` and, when servers changed, `agent/mcp.json`, each through a temporary and a rename, with `.env` at mode 0600. A symlinked file is written through, so the link stays. Re-running is safe and is the normal way to change something: every question's default is the current value, and pressing Enter through all of them leaves the files as they were. A `config.toml` that is missing `[roles]` or has a legacy `[discord]` table is not refused: the wizard repairs or migrates it.

It keeps every setting it does not ask about (`[general] timezone`, `[approval] mode` and `policy`, `[runs]`, `[sessions]`, `[models]`, `[providers]`, the approval rules and anything else you added), but it does not keep comments, because it rewrites the file. `rho setup` needs a terminal; `--yes` does not.

A hand-written `config.toml` is equally valid; `rho setup` is a convenience, not a requirement. MCP servers go to `agent/mcp.json` (pi's file) under the data directory.

## The config file

rho reads `config.toml` from the file named by the `RHO_CONFIG` environment variable when it is set (it must exist; use it with `bun run`, where the executable is Bun). Otherwise it uses the first of these that exists:

1. `config.toml` next to the `rho` executable;
2. `$XDG_CONFIG_HOME/rho/config.toml` (default `~/.config/rho/config.toml`).

Start from `example.toml`, configure one or more platforms under `[platforms.<name>]` (or leave `[web]` enabled), and set your roles. Secrets go in `.env` in the same directory as the config file, for example `DISCORD_BOT_TOKEN=...`, `TELEGRAM_BOT_TOKEN=...`, `SLACK_BOT_TOKEN=...`, `SLACK_APP_TOKEN=...`, `MATRIX_ACCESS_TOKEN=...`, and your model provider's key (`OPENROUTER_API_KEY=...`, etc.). A legacy top-level `[discord]` table is rejected by `rho serve` with a message pointing at `[platforms.discord]`; run `rho setup` (or `rho setup --yes`) to migrate it.

The `[general]` section holds:

- `timezone`: an IANA zone (default: the system's).
- `data_dir`: where rho keeps `rho.db`, `agent/`, `sessions/` and `logs/` (default `$XDG_DATA_HOME/rho/data`, i.e. `~/.local/share/rho/data`).
- `work_dir`: the agent's workspace, with received files in `inbox/` (default `$XDG_DATA_HOME/rho/workspace`).

`~` expands to your home directory; relative paths resolve against the config file's directory. rho creates the data and work directories itself.

The `[runs]` section controls limits and progress display: `progress = "default"` (the turn counter) or `"detailed"` (shows every succeeded tool call, led by an emoji for the kind of tool, such as 📖 read, 💻 bash, 🔌 MCP tools, 🔧 anything else, which the default turn line shows too; in the terminal dim lines stay in the transcript, on messaging platforms they grow in one edited message up to the last 15 lines with `… N earlier` above and honour `cleanup_progress`).

### Providers and models

- `[providers.<id>]` with an id pi knows (for example `openrouter`) changes that provider, such as its `base_url`. `[models."<provider>/<model>"]` then only overrides catalog metadata (`context_window`, `vision`).
- `[providers.<id>]` with a new id adds a provider; it needs `api` and `base_url`. pi knows no models for it, so list every model you want to use under `[models."<provider>/<model>"]`; a model that is not listed there cannot be used in a role.
- **Retries and fallbacks:** session roles (`default`, `smol`, `cron`, `memory`) use pi's 3-try exponential backoff (2/4/8 s) on transient failures before falling back through `role.fallback`. Direct `approval` and `vision` calls use the same 3-try backoff on `429`/5xx/overload responses plus `role.fallback`; `title` and `reflect` remain best-effort.

## Web search

- **`web_search(query, max_results?)`** searches using the single provider in `[search] provider`: `brave`, `searxng`, `tavily`, `exa`, `duckduckgo`, or `off` (if `[search]` is absent, `web_search` is off and not registered). One provider is used at a time with no fallback chain; errors go straight to the model.
  - `duckduckgo` needs no key.
  - `brave`, `tavily` and `exa` read their API key from `.env` (defaulting `api_key_env` to `BRAVE_API_KEY`, `TAVILY_API_KEY` or `EXA_API_KEY`); that variable is hidden from the agent's shell.
  - `searxng` takes `base_url = "http://..."` (with JSON search output enabled on the instance).
- **`web_fetch(url, max_chars?)`** fetches any `http://` or `https://` page (including loopback and private addresses) and returns readable text (Markdown for HTML), bounded in download size (2 MiB), time (20 s) and output length (default 20,000, max 50,000 characters). It is registered even when search is `off`.
- Both tools are read-only, never ask for approval, and are available in main sessions, subagents and cron tasks.

## Platforms

Every messaging platform lives under `[platforms.<name>]` (`discord`, `telegram`, `slack`, `matrix`) and connects outbound only (no public webhook URL needed). Every enabled platform runs at once inside a single `rho serve`; set `enabled = false` to keep a platform's config table while turning it off. A platform that fails to start (a wrong token, its service unreachable) is logged and left out until the next start; `rho serve` keeps running on the others, and the WebUI and `rho tui` stay usable even when every messaging platform failed. All platforms can also be configured in the WebUI under **Settings → Platforms**.

Common rules across all messaging platforms:

- **Owner only:** only messages from `owner_id` are acted on; everyone else is ignored.
- **Places:** a direct conversation handles every message; a group conversation handles only mentions (or replies to rho on Telegram) unless listed in `channels` / `chats` / `rooms`. Threads and forum topics are places of their own.
- **Home channel:** `home_channel` (`"dm"` or a channel / chat / room ID) is where rho posts notices of its own, such as `⚠️ rho is shutting down...`.
- **Formatting:** replies convert Markdown to each platform's format (Telegram HTML, Slack mrkdwn, Matrix HTML + plain `body`) and automatically fall back to plain text if rejected.
- **Secrets:** only Discord, the terminal (`rho tui`) and the WebUI have masked secret prompts. An `/install` that needs a secret on Telegram, Slack or Matrix directs you to enter it in the WebUI settings or `rho tui`.

### Discord (`[platforms.discord]`)

In the Discord developer portal:

1. Create an application and a bot; copy the token into `.env` as `DISCORD_BOT_TOKEN`.
2. Enable the **Message Content** privileged intent.
3. Invite it with the scopes `bot` and `applications.commands`, and the permissions View Channels, Send Messages, Read Message History, Add Reactions, Attach Files.

Only `platforms.discord.owner_id` (digits) is heard. Guild channels require an `@mention` unless listed in `platforms.discord.channels`. `platforms.discord.home_channel` is `"dm"` or a channel ID.

### Telegram (`[platforms.telegram]`)

1. Message `@BotFather` (`/newbot`) to create a bot and store its token in `.env` as `TELEGRAM_BOT_TOKEN`.
2. Message `@userinfobot` to find your numeric `owner_id`.
3. Open your bot in Telegram and send `/start` once so rho can message you first (required for `home_channel = "dm"` and cron posts).

rho connects via long polling (`getUpdates`) and clears any existing webhook on startup. In groups, BotFather's default privacy mode already delivers commands, `@mentions`, and replies to rho, matching rho's place rules (no `/setprivacy` change needed unless you want rho to read every message in a listed chat in `platforms.telegram.chats`). Forum topics are places of their own. Approvals use inline keyboard buttons, `/model` opens a paged button picker, and `/` commands are registered via `setMyCommands`. Limits: 4096 characters per message (long replies attach `reply.md`), 20 MB bot download limit for incoming files.

### Slack (`[platforms.slack]`)

rho connects to one Slack workspace via **Socket Mode** (no public URL):

1. Run `rho setup platform` (or open **Settings → Platforms → Slack → Show app manifest** in the WebUI) to copy the app manifest JSON.
2. At [api.slack.com/apps](https://api.slack.com/apps), choose **Create New App → From a manifest**, paste it, and **Install to Workspace**.
3. Under **Basic Information → App-Level Tokens**, create a token with scope `connections:write` (`xapp-…`) and save it as `SLACK_APP_TOKEN`.
4. Under **OAuth & Permissions**, copy the Bot User OAuth Token (`xoxb-…`) and save it as `SLACK_BOT_TOKEN`.
5. Set `owner_id` to your Slack member ID (Profile → `⋯` → Copy member ID, starting with `U` or `W`).

Invite the bot to any channel you list in `platforms.slack.channels` or set as `home_channel`. Slash commands use `/rho <command> [args]` (for example `/rho new`, `/rho session list`, `/rho model`); note that Slack slash commands carry no thread context, so `/rho` acts on the channel's place even when typed in a thread. Approvals use Block Kit buttons; bare `/rho model` posts a numbered list. Slack bots have no typing indicator outside the Assistants API, so the edited progress message shows live status.

### Matrix (`[platforms.matrix]`)

rho connects via `/sync` long polling and supports **unencrypted rooms only** in v7:

1. Create a bot account on your `homeserver` (e.g. `https://matrix.org` or your own Synapse/Conduit instance).
2. In `rho setup`, either paste an access token or log in once with the bot's username and password (the password is never saved; the token goes to `.env` as `MATRIX_ACCESS_TOKEN` and the device ID is kept in `<data_dir>/matrix/state.json`).
3. Set `owner_id` to your MXID (`@you:server`).

rho joins rooms only on invites from `owner_id` and declines other invites. In an encrypted room, rho logs a warning and posts a one-time notice asking for an unencrypted room. To create an unencrypted room in Element, turn encryption off under **Security & Privacy** before inviting rho — or set `home_channel = "dm"` and let rho create an unencrypted DM and invite you. Use `!` commands (`!new`, `!status`, `!model`) because Element intercepts unknown `/` commands (`/` is accepted too). Approvals pre-react with `✅` once, `🔁` session, `♾️` always, and `❌` deny — tap a reaction (or use `!approval` / `!deny`). Bare `!model` posts a numbered list.

## Run

```bash
rho serve                   # add --log-level debug for more output
```

**Restarts.** When `rho serve` stops (Ctrl+C, `SIGTERM`, or a restart from the web UI's settings), it first posts `⚠️ rho is shutting down...` to every platform's home channel (see [Platforms](#platforms)); a crash posts nothing. Runs in flight are cut off without a message in their places. On the next start rho resumes them: it gives every tool call the run left unanswered an "interrupted by a restart" result, says `Resuming <title> (<short>) after restart…` in the session's place, and prompts the session to continue from where it stopped. It does not send your message again. A resumed run is still judged against what you asked: approvals see the words you sent in that run, not rho's "continue" prompt. A run is resumed automatically at most once; if it is cut off again, rho says it was interrupted twice and leaves it for you. Set `auto_resume = false` under `[runs]` to turn this off: on the next start nothing is resumed or posted, and a cron task cut off mid-run is recorded as `interrupted`. A restart from the web UI's settings does not interrupt anything: it waits for runs to finish first.

### Logs

rho writes its log to `<data_dir>/logs/rho.log` and rotates it by size: at `max_size_mb` the file becomes `rho.log.1` (the older ones shift up) and at most `keep` rotated files are kept. When stdout or stderr is a terminal the lines go there too, so `rho serve` under systemd or `nohup` writes each line once. The web UI's Settings has a read-only **Logs** tab: it follows the newest lines, filters by level and text, loads earlier lines, and opens rotated files.

```toml
[log]
level       = "info"       # debug | info | warn | error; --log-level wins over this
max_size_mb = 10
keep        = 5
```

## Terminal

```bash
rho tui
```

`rho tui` gives you the same agent in a terminal. It is a client of a running `rho serve`:

- with a serve running, it attaches to `<data_dir>/rho.sock` and shares that gateway: same commands, same approvals, its own session;
- with none running, it starts a private engine in-process for this terminal and says so. It binds no socket and runs no cron triggers (`/cron` is not registered and the scheduler never starts; entries fire under `rho serve` only). A lock file keeps a `rho serve` out while it runs (see "Sessions").

The socket is owner-only (mode 0600) and takes one client at a time; a second `rho tui` is told so and closes. The terminal has one place, `tui`, and shows one session at a time; `/session load` or `/resume` brings another here (replacing the transcript from its session file, with compacted parts shown as `earlier messages compacted` and tool calls shown only when `progress = "detailed"`). Output produced while no terminal is connected is held (up to 256 frames) and shown when it reconnects.

The screen runs in full-window alternate-screen mode (`TuiAltScreen`): the transcript scrolls and follows the end (scroll with `PgUp`/`PgDn` or the mouse wheel; drag to select and copy via OSC 52; `Ctrl+Shift+↑`/`↓` jump between your messages; `Ctrl+F` opens transcript search with `Enter`/`Shift+Enter` for next/previous match and `Esc` to close), while the status line and editor stay fixed at the bottom. On quit (`Ctrl+C`), the terminal restores without dumping the transcript and prints `rho: session <short> · /resume <short>`. From the top:

- the messages: bold `you` and `rho`, system lines, and thin full-width rules between completed runs (no rule on steering), with replies drawn as markdown;
- while a run works, a progress line with a spinner and the latest step (`⏳ Queued.` or `↪️ Steered.` for a moment after a message is queued or steers the run; with `[runs] progress = "detailed"`, succeeded tool calls appear dim in the transcript);
- the status line, the only divider: on the left the attached session as `<short>:<title>` (`new session` when there is none), followed while running (including an `/install` at this place) by a spinner and `+N sub` when subagents are active (nothing extra when idle; detached sessions are not shown — use `/status`), on the right the model, the context used out of the model's window (`12.3k/200k`, `?` when unknown) and the clock;
- the editor, with no border.

In the editor, Enter sends; Shift+Enter, Alt+Enter or Ctrl+J starts a new line; ↑/↓ on the first or last line walk back through what you sent since `rho tui` started; Ctrl+C quits. Typing `/` opens a dropdown of the commands and what they do; after a command and a space it lists completions for the argument, such as session ids and titles. Tab or Enter takes the highlighted item.

An approval prompt is a box above the status line: the tool and the session that raised it, the call, why it was asked (and why the approval model escalated, when it did), what `Always allow` would save, and the buttons `Allow once`, `Allow for session`, `Always allow` and `Deny` (only those the prompt offers). While the editor is empty, ←/→ choose a button and Enter answers. Enter does nothing for half a second after a prompt appears, after Tab moves in, or after the box fits the terminal again, and for 1.2 seconds after you send a message or the editor becomes empty — longer than a keyboard waits before it repeats a held key. Every Enter in that time starts the wait again, so an Enter meant for a message, a second one after sending it, and a held Enter cannot answer. While the editor holds a draft, the keys are the editor's, except Tab: it moves into the box, where ←/→ and Enter work as above, and Esc leaves it. While the draft is a command (it starts with `/`), Tab is the editor's too, and the box says `empty the editor to answer`. While a secret is being asked, the editor's Enter is the secret's, so the box is reached only through Tab, and typing `/` does not open the command dropdown. The box takes no keys while it does not fit in the terminal. A prompt whose text is longer than the box shows is written in full to the messages above when it is shown, and the box ends with `(full text above)`. Prompts wait oldest first, with `1/2` in the corner while more than one waits. `/approval` and `/deny` typed without an id answer the prompt in the box, by its id — but only the prompt that was in the box when you began typing, and only once it has been there for half a second. Otherwise nothing is answered and rho says `The prompt changed while you typed; nothing was answered.`; with no prompt shown it says `Nothing is waiting for approval.`, and with the terminal too narrow to draw the box, `The prompt is not shown; widen the terminal to answer.` Typed with an id, they go to rho as written.

A terminal cannot be handed a file, so `send_file` and received images are named by path instead.

Each session gets a short title from the `title` role after its first run, shown in the status line and stored in `rho.db`. A title that cannot be produced leaves it unset and never delays the reply. While the terminal owns the screen, rho's log lines go only to `<data_dir>/logs/rho.log` (see [Logs](#logs)).

## Approval

rho asks you before the agent does something risky. `[approval] mode` in `config.toml` sets who decides:

- `ask` (default): rho asks you.
- `auto`: the `approval` role (falls back to `default`) decides; `policy` is extra text it is given. It can approve, deny or escalate to you.

**Decision models (experimental).** With `approval_decision = true` under `[experimental]`, `roles.approval` (and its fallbacks) names a decision model rather than a chat model, called through an OpenRouter-compatible Decisions API (`POST <provider base URL without /v1>/alpha/decisions`). `roles.approval` must then be set, cannot be an `@role` reference, and no other role may refer to `@approval`. rho asks two yes/no questions, whether the call is plainly in scope of what you asked and whether it is destructive, and maps the two probabilities with fixed thresholds: approve when in scope is at least 0.9 and destructive below 0.3; deny when in scope is at most 0.1, or destructive is at least 0.9 with in scope below 0.5; anything else escalates to you (and, unattended, is denied). A refusal, an error or no answer within 30 seconds also escalates; errors try the next fallback first. `policy` is passed to both questions. Costs are recorded under the `approval` role.

```toml
[experimental]
approval_decision = true

[roles]
approval = "openrouter/<decision-model>"
```

What needs approval:

- a `write` or `edit` outside the workspace (except unlinked `MEMORY.md` and `USER.md`);
- a shell command that matches a dangerous pattern: recursive deletion, `chmod 777`, `mkfs`/`dd`, writes into `/etc` or `~/.ssh`, `curl | sh`, killing processes or services, SQL `DROP`/`TRUNCATE`, container rm and prune, and similar;
- an MCP tool that is not read-only (configured `allow`, `ask` and `deny` rules under `[approval]` control specific `mcp__<server>__<tool>` calls);
- `cron_add`, `cron_edit`, and `cron_control` (a cron entry outlives the run that makes it); a `cron_add` with pre-grants (or a `cron_edit` setting pre-grants or changing the body of an entry that holds pre-grants) is asked once, never saved as "always", and the prompt lists them;
- a tool rho does not know.

Everything else runs without asking.

### Rules

Rules are written `Tool(pattern*)`, for example `Bash(git status*)`, `Write(/home/me/notes/**)`, `mcp__server__tool`. `allow`, `ask` and `deny` lists go in `[approval]`; precedence is deny, then ask, then allow. A shell command is split into parts and each part is matched on its own.

```toml
[approval]
mode = "ask"
timeout_seconds = 300
allow = ["Bash(git push*)"]
deny = ["Bash(rm -rf ~*)"]
```

`deny` and `ask` rules match the command as written, after rho strips wrappers (`sudo`, `env`, `timeout`, a leading backslash or absolute path), and also see the commands inside `$(…)`, backticks, `sh -c`, `if`/`while`/`for`/`case` bodies, `find -exec`, `xargs`, and `awk` `system()`/`|` pipes. The shell analyzer is backed by `tree-sitter-bash`; any command with a syntax parse error still runs hard-limit and `deny` checks on the raw text, then requires once-only approval. Approval is not a sandbox (ADR 0002).

"Always allow" saves a rule in `rules.toml` next to `config.toml`. rho rewrites that file whole, so comments in it are lost (keep commented rules in `config.toml`). rho reads it at startup and after its own writes, never because the file changed: a hand edit applies after a restart, and rho will not save to it while it is invalid. rho records every rule it saves in `rho.db`; at startup it logs one warning naming any allow rule in `rules.toml` that it did not save (`rules.toml has allow rules rho did not save: …; they apply, but check they are yours`). A bad file at startup stops `rho serve`.

### Hard limits

- Never run, whatever the mode or rules: `rm -rf` on `/` or `~`, fork bombs, `mkfs` or `dd` on disks, and anything your `deny` rules match.
- Always ask, with only "Allow once" and "Deny" offered: writing **or reading** `config.toml`, `.env` or `rules.toml` (reading one hands the agent every secret in it), **reading** pi's credentials (`<data_dir>/agent/auth.json` and `mcp-auth.json`), writing rho's `<data_dir>/agent/` outside `skills/` and unlinked `mcp.json` / `MEMORY.md` / `USER.md`, writing `~/.ssh`, killing rho, and anything your `ask` rules match.

### On messaging platforms

A prompt shows the call, why it needs approval, and the offered choices: Allow once, Allow for session, Always allow, Deny (buttons on Discord, Telegram and Slack; pre-reacted `✅`, `🔁`, `♾️`, `❌` reactions on Matrix). When there is no rule rho could save for the call (for example `find * -delete`, or a command with a `$(…)` substitution), only Allow once and Deny are offered. You can also answer with `/approval [once|session|always]` or `/deny` (`!approval` / `!deny` on Matrix; `/rho approval` / `/rho deny` on Slack). Any other message steers the run and leaves the prompt open. With no answer within `timeout_seconds` the call is denied and the prompt says `⌛ Timed out; not run`. A denied call is not run; the agent is told why and not to work around it.

Approval is not a sandbox (ADR 0002): it catches common mistakes, not a determined or injected agent. You are responsible for the security of the machine rho runs on.

## Reflect

When the `reflect` role is set, a second model reads each run before the reply is posted: the owner's request, the agent's text, and each tool call with the start of its result. It answers one of four things:

- `OK` — post the reply as written;
- `ASIDE: <note>` — post the reply with a short italic note;
- `CONCERN: <what>` — the reply is wrong or misleading, so the agent revises it once;
- `BLOCKER: <what>` — the same, and the log names why.

The revision replaces the posted text in the session, so the next turn sees what you were actually told, and it is not reviewed again.

It reviews attended runs and cron tasks alike: a cron entry's reply is checked before it is posted, too.

Reflect is **off unless `reflect` is set** — there is no second model call and no added latency. It also skips runs that do not need it: a short reply with no tool calls, a stopped run, and a failed one.

A broken reviewer never costs you your reply: an error, a timeout, or an answer rho does not understand means the reply is posted as written and the log says so.

```toml
[reflect]
max_chars        = 12000
withheld_results = ["read"]   # a tool whose results the reviewer must not see
timeout_seconds  = 20
```

`max_chars` bounds what the reviewer reads: the oldest tool calls are dropped first, and the owner's request and the reply always survive. Tool **arguments** are always shown to the reviewer (they are what makes a judgment possible); `withheld_results` only hides results. So a command that carries a secret in its arguments is visible to the reflect role's model. If that matters, unset `reflect` or point the role at a model you trust with it.

## Memory

rho keeps two small markdown files, which it reads at the start of every session and may edit as it goes:

- `MEMORY.md` — rho's own notes (default cap 8 KiB);
- `USER.md` — what rho knows about the owner (default cap 4 KiB).

They live in `<data_dir>/agent/`, and you are free to read and edit them; the agent's prompt names their absolute paths so a write lands in the right file. Unlinked `write` and `edit` calls to `MEMORY.md` and `USER.md` need no approval in any mode (unless blocked by a `deny` rule; `bash` writes to them remain ordinary commands). rho condenses a file rather than letting it grow: a write that would push one past its cap is refused before approval, with the cap named, and rho is expected to shorten the file first.

A **snapshot** is what a session sees. It is taken at the session's first run, after a compaction, and after an idle gap longer than `idle_refresh_minutes` — so editing a memory file does not change a session that is already running, which is what makes what rho remembers predictable.

A **nudge** reminds rho, every `nudge_every_turns` turns (default 20), to consider whether anything from the conversation belongs in a memory file.

**Upkeep** is a built-in nightly cron task (`0 3 * * *`, running on the `memory` role) created once at `rho serve` start when memory and cron are enabled. It reviews recent conversation text since the last successful upkeep, adds durable dated facts, condenses or deletes stale notes, skips the model call when nothing new arrived, and posts nothing (`(silent)` in `/cron`; output stays in `cron_history`). Pause it with `/cron pause <id>`, ask rho to reschedule or adjust it via `cron_edit`, or remove it permanently with `/cron delete <id>` (deleted entries are not recreated).

**Recall** searches past sessions. rho asks it through the `memory_recall` tool; the search is a substring match over session files, so a two-character Chinese word is found, and `memory_status` shows what this session's snapshot holds and how full each file is. Both are read-only, so they need no approval.

```toml
[memory]
enabled              = true
memory_bytes         = 8192
user_bytes           = 4096
nudge_every_turns    = 20   # 0 turns the nudge off
nudge_every_minutes  = 0    # also nudge on time, if set
idle_refresh_minutes = 5
```

## Soul

`<data_dir>/agent/SOUL.md` is yours to write: who rho is, its tone, and how it works. rho never creates it.

- When it exists, main sessions, detached sessions and cron tasks carry it in their prompt as your own instructions, ahead of the memory files. Subagents, installs and upkeep do not.
- It is read at a session's first run, after a compaction, and on `/refresh`. An edit shows in a new session or after `/refresh`.
- Its cap is fixed at 4 KiB (UTF-8 bytes). A file over the cap is not loaded at all, never cut, and `rho serve` warns at startup with its size.
- The agent changing it always asks you, once only, as any write to rho's agent directory does.

## Cron

rho can be told to do something later, or on a schedule:

- **A task** is a prompt rho runs in a fresh session with the `cron` role (or the entry's configured role, such as `memory` for the built-in nightly upkeep). Its reply is posted in the place the entry names, or kept silent when `(silent)` (stored in `cron_history` only).
- **A job** runs a script. Put it in `<data_dir>/cron/scripts/`, or give an absolute path. It runs as rho's user, in the workspace, with a timeout (`cron.job_timeout_seconds`, default 300 s).
- **A reminder** is a job that only prints its text.

```toml
[cron]
enabled             = true
job_timeout_seconds = 300
tick_seconds        = 30
```

Talk to rho about it, or use the command:

- `/cron` (or `/cron list`) lists entries with their next time (non-`cron` roles are shown, and silent entries show `(silent)`);
- `/cron add 0 9 * * 1-5 summarise what changed in the repo` creates a task at 09:00 on weekdays;
- `/cron add 2026-11-20 09:00 remember the milk` creates a one-off reminder;
- `/cron pause <id>`, `/cron resume <id>` and `/cron delete <id>` change an entry; the id can be given by its first 8 characters.

The agent has the same power through tools: `cron_add`, `cron_edit`, and `cron_control` (which need approval, as any write does), and `cron_list` and `cron_history` (read only).

**Pre-grants** are allow rules you agreed to when the entry was made; they apply only to that entry's runs. They can raise what an unattended run may do, and they can never override a hard limit. `cron_add` refuses broad ones (a bare `Bash`, `Bash(*)`, a bare `Write`, `Write(/**)`, a wildcard tool name) and a stored one of that shape, or a malformed one, is dropped with a warning when the run starts.

**Output stays out of sessions.** A job's output is posted as a message. It enters a session only when you reply to that message, and then only for that run.

**Unattended runs.** A cron run has its own approval run, separate from your chat in the same place: its pre-grants, prompts and denial count never touch yours, and the reverse. It has nobody watching: in `ask` mode every call that needs approval is denied, and in `auto` mode the approval role decides (an escalation is a denial). A task trigger that was running when rho stopped is resumed once on the next start (unless `[runs] auto_resume = false`), in its own session file, and its approvals still see the entry's prompt; one cut off a second time is recorded as `interrupted` and you are told. A trigger that was claimed but had not started fires on the next start. The nightly memory upkeep is not resumed: an interrupted upkeep is recorded as `interrupted` and the next night's run covers the same material. A job (script) that was cut off is recorded as `interrupted` and not re-run; a repeating entry that missed its time while rho was down records a skip and moves to the next time; a one-off that missed its time fires at startup.

**Scripts are not sandboxed** (ADR 0002). A job has every right rho has.

## Sessions

Command replies lead with an emoji so they stand apart in a channel (📊 `/status`, ⏰ `/cron`, 🔄 `/refresh`, 🆕 `/new`, 🤖 `/model`, 🗜️ `/compact`, ❓ `/help`, ⏹️ `/stop`, ✅ a successful `/install`).

A session is a conversation with its history; a place (a DM, channel, group, room, thread, the terminal, or the web chat) only shows one. A place has at most one *attached* session, the one its messages go to. A session with no place is *detached*: it keeps running, and its reply is posted to its *report place* with a `**<title>** (<short>)` header. Each session has an id; any prefix of at least 4 characters that is unique works wherever an id is asked for.

- `/new` (same as `/session offload`) detaches the current session, running or not, and the next message starts a fresh one.
- `/bg <text>` runs the text in a new background session that reports here.
- `/session list` shows every session with where it is and its state; `/session info <id>` describes one; `/session load <id>` (and `/resume <id>`) attaches it here (moving it from another place, which is told; on every messaging platform without a session transcript view it appends a clipped recap of the last 5 owner/rho exchanges); `/session redirect <id>` makes it report here; `/session delete <id>` deletes it after a confirmation.
- Detached runs are attended: the same limits apply, but there is no progress display and no typing indicator.
- On messaging platforms, a prompt for approval names its session when it is not the attached one; in the terminal, every prompt names its session. A button or reaction answers its own prompt. `/approval [scope] [id]` and `/deny [id]` answer session `<id>`'s oldest prompt; without an id they answer the attached session's (in the terminal, the prompt the popup is showing, and a running subagent's prompts count as its own).
- One engine per data directory: `<data_dir>/rho.lock` holds the owner's pid. `rho serve` refuses to start while a private `rho tui` engine is running (`a private rho tui is running on this data dir (pid <n>)`), and a private engine refuses while serve runs. A lock left by a dead process is replaced.

## Commands

| Command | What it does |
| --- | --- |
| `/new` | Detach this session; the next message starts a fresh one |
| `/resume [id]` | Load session `<id>`, or list recent sessions (opens session picker in the TUI) |
| `/status` | Show this place's session/run/subagents (including a running `/install`)/model/plan/prompt and rho's detached runs & MCP servers |
| `/bg <text>` | Run this in a background session that reports here |
| `/session list \| info <id> \| load <id> \| offload \| redirect <id> \| delete <id>` | Manage sessions (see "Sessions") |
| `/stop [id]` | Stop the current run, or session `<id>`'s |
| `/queue` (`/q`) | Queue a message for after the current run |
| `/steer` | Steer the current run |
| `/compact` | Compact the session |
| `/model <provider/model>` | Override the model for a place; `/model reset` reverts |
| `/approval [scope] [id]`, `/deny [id]` | Answer an approval prompt |
| `/cron [list \| add <when> <text> \| pause <id> \| resume <id> \| delete <id>]` | Manage scheduled entries |
| `/refresh` | Reload skills and reconnect MCP servers in this session |
| `/install <request>` | Search, stage, vet and install a skill or MCP server; on Discord the deferred reply reads `📦 Trying to install …` while it runs, and the result (`✅ …`, or `⚠️ Nothing was installed.`) follows |
| `/skill list \| remove <name>` | List or remove installed skills |
| `/mcp list \| remove <name>` | Show MCP servers and connection status, or remove one |
| `/help` | List the commands |

Run `/help` for the exact list.

On Discord, `/session`, `/skill`, `/mcp` and `/cron` are registered with native subcommands (`/skill remove`, `/cron add`, …): Discord offers the subcommand, and what follows it is one plain text field with no autocomplete.

## Subagents and plans

The agent can delegate and keep a visible plan; both are tools it calls.

- **`subagent(task, role?, background?)`** runs a self-contained task in a session of its own and returns its final reply labelled with its short id (or, with `background: true`, returns its short id immediately while it works). It defaults to the `smol` role and may name any configured role. Subagents stay in memory with their full context until the parent session's idle disposal, so **`subagent_send(id, message, background?)`** can steer a running background subagent or continue an idle one. When a background subagent finishes, it steers an active parent run or queues a wake-up run on an idle parent. Its approvals go wherever the parent's go, live: a gated call inside it prompts you in the same place, labelled with its session, and `/new`, `/session load` or `/session redirect` moves the prompt with the parent's. It is attended exactly when the parent is, inherits the parent's pre-grants, has the same run limits counted from each continuation's start, and `/stop` stops running subagents with the parent. A subagent is never listed in `/session list`, never recalled, cannot spawn subagents (and cron tasks cannot spawn background subagents) or install anything of its own, and its plan lives only as long as it does.
- **`update_plan(steps)`** replaces the session's step list (`pending`, `in_progress` — at most one — or `done`). The plan shows in the progress line (`3/7 <step> · n/max: …`), in `/session info` and in the terminal's status line, and it survives compaction and restarts: it is stored in `rho.db` keyed by the session. Deleting a session deletes its plan.


## Installing skills and MCP servers

One entry point — `/install <anything>` for you, or `install(request)` for the agent (plus read-only `skill_list` and `mcp_list`) — handles URLs, git repos, npm/PyPI packages, plugins and plain-language requests:

- **Staging and vetting subagent:** an install runs a subagent on the `default` role with `web_search` (when enabled), `web_fetch`, `stage(source)`, and staging-confined `read`, `ls`, `grep` and `find`. Nothing in `<data_dir>/staging/<id>` is executed during vetting. `stage` clones git repos shallowly (`--depth 1`, non-interactive) and strips `.git`, fetches `http://` or `https://` files and archives (up to 5 redirects, 50 MiB, 60 s, 10,000 entries), copies local paths only from inside the workspace (checked after resolving `..` and symlinks, so the subagent cannot pull in `~/.ssh` or `.env`), and pins + fetches `npx`/`uvx` packages from npm/PyPI so the subagent reads the exact version that will run. Symbolic and hard links are skipped and recorded.
- **Vetting decides what asks (ADR 0004):**
  - When the subagent finds no risks (`ok`), the skill(s) copy to `<data_dir>/agent/skills/<name>` and/or the MCP server entry writes cleanly to `<data_dir>/agent/mcp.json` immediately without an extra install confirmation.
  - When it cannot tell what to install (`unclear`), it reports back and asks before changing anything.
  - When it finds risks (`risks`), rho prompts **Allow once** / **Deny** (even in `auto` mode, with no rule/grant bypass) listing the concrete risks found; unattended runs are refused before anything is fetched.
- **Secrets and prerequisites:** every `${VAR}` a server's `env` or `headers` uses is a value you are asked for (API keys, and settings such as a server URL), declared or not. Each name is checked for collisions against OS allowlist vars, `.env` and live env before prompting through your platform's masked secret input, with `approval.timeout_seconds` to answer, then stored atomically in `.env` (mode `0600`) and referenced as `${VAR}` in `mcp.json`. External prerequisites (like `docker` or system binaries) are reported rather than installed.
- **Direct commands:** `/skill list | remove <name>` and `/mcp list | remove <name>` inspect and remove installed entries directly without waking an agent; `/refresh` reloads skills and reconnects MCP servers in the current session.

## MCP servers

MCP servers configured in `<data_dir>/agent/mcp.json` default to `exposure = "deferred"` in memory (explicit `direct`, `codemode`, `hidden`, and `toolExposure` settings stay intact). Stdio servers run with `inheritEnv: false`: rho passes only the OS allowlist (`PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LANGUAGE`, `LC_*`, `TERM`, `TMPDIR`, `TZ`) plus variables declared in that server's `env` block, resolving `${VAR}`/`$VAR` against `.env` and host env. The install subagent does not choose an exposure, so an installed server is `deferred` and the agent discovers its tools via `tool_search`; set `exposure = "direct"` in `mcp.json` if you want a server's tools loaded directly. A run's first message waits up to 5 s for servers still connecting so their tools are there on its first turn, and the agent is told that rho connects the servers and supplies their secrets, so it calls their tools without reading `.env` or `mcp.json`. Server connection status and tool counts are shown on session startup, after `/refresh`, and in `/mcp list`.

## Security

rho does not sandbox anything. The agent's shell commands and MCP servers run with every right of the Linux user rho runs as. Run rho as a dedicated user, on a machine you are prepared to have the agent use freely.

The agent's shell does not see the values in `.env`: rho removes every variable `.env` defines, every provider's `api_key_env`, the variable pi reads each provider's key from, and every configured platform's token variables (enabled or disabled) from the environment of the commands the agent runs, and stdio MCP servers receive only the OS allowlist and their declared `env` entries through rho's transport filter. The agent's shell also omits `<agentDir>/bin` from `$PATH` and loses `RHO_CODING_AGENT_DIR`, `PI_CODING_AGENT_DIR` and `PI_PACKAGE_DIR`, which rho sets for pi in its own process, and the shell rules read `$PI_CODING_AGENT_DIR`/`$RHO_CODING_AGENT_DIR` (braced too) as the agent dir, as they read `$HOME`. A script that needs one must be given it explicitly. rho itself still reads them. A session also loads no pi extensions, skills or prompt templates from the workspace (`<workspace>/.pi`) or from `~/.agents/skills`; only the agent dir's resources load.
