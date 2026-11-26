# rho

A personal agent gateway built on the pi SDK. One compiled executable; Discord is the first platform.

## Install

Download the `rho` binary for your platform from the releases page and put it on your `PATH`, or build from source (needs Bun 1.4.4):

```bash
bun install
bun run build        # writes the executable to dist/
```

## Set up

```bash
rho setup            # asks, then writes config.toml and .env
rho setup <section>  # run one section: provider, platform, search, or mcp
rho setup --yes      # take every default and write without asking
```

The wizard walks four sections in order:

1. **Provider, model and roles:** the provider (a browser sign-in or an API key through pi's own login; optionally a custom endpoint, written as `[providers.<id>]`), then the `default` and `smol` models (type to filter the list; a model that reasons asks its thinking level), and optionally the other roles. A failed login offers to try again, to use an API key, or to skip (rho serve then needs the key in `.env`);
2. **Platform:** your Discord user ID, the channels, the token's variable name, and the bot token (asked only when no token is set in the environment or in `.env`; Enter leaves it for later: `rho tui` runs without it, and `rho serve` refuses to start until it is set);
3. **Web search:** the `web_search` provider (`brave`, `searxng`, `tavily`, `exa`, `duckduckgo`, or `off`; defaults to the current provider or `duckduckgo`), plus its API key variable and secret in `.env` (for `brave`, `tavily`, `exa`) or `base_url` (for `searxng`);
4. **Custom MCP:** see the configured servers, add one as `name: command args`, remove one, or mark one trusted.

Pressing `Esc` at any question skips the section it is in, drops that section's answers so far, and leaves its part of the config untouched. `Ctrl+C` quits without writing anything (the one exception: a provider login that already succeeded keeps the credential pi saved). A first setup that skips section 1 ends normally; rho's own `roles.default is required` then says what is missing when it starts.

The time zone (`[general] timezone`, default: the system's), the approval mode (`[approval] mode`, default: `ask`) and the approval role's extra guidance (`[approval] policy`) are set in `config.toml` directly rather than in setup.

It only writes files, and it writes them whole: `config.toml`, `.env` and, when servers changed, `agent/mcp.json`, each through a temporary and a rename, with `.env` at mode 0600. A symlinked file is written through, so the link stays. Re-running is safe and is the normal way to change something: every question's default is the current value, and pressing Enter through all of them leaves the files as they were. A `config.toml` that is missing `[roles]` or `[discord]` is not refused: the wizard asks for those values and repairs them.

It keeps every setting it does not ask about (`[general] timezone`, `[approval] mode` and `policy`, `[runs]`, `[sessions]`, `[models]`, `[providers]`, the approval rules and anything else you added), but it does not keep comments, because it rewrites the file. `rho setup` needs a terminal; `--yes` does not.

A hand-written `config.toml` is equally valid; `rho setup` is a convenience, not a requirement. MCP servers go to `agent/mcp.json` (pi's file) under the data directory, and marking one trusted adds it to `[approval] trusted_mcp`.

## The config file

rho reads `config.toml` from the file named by the `RHO_CONFIG` environment variable when it is set (it must exist; use it with `bun run`, where the executable is Bun). Otherwise it uses the first of these that exists:

1. `config.toml` next to the `rho` executable;
2. `$XDG_CONFIG_HOME/rho/config.toml` (default `~/.config/rho/config.toml`).

Start from `example.toml` and set `discord.owner_id` and your roles. Secrets go in `.env` in the same directory as the config file, for example `DISCORD_BOT_TOKEN=...` and your model provider's key (`OPENROUTER_API_KEY=...`, etc.).

The `[general]` section holds:

- `timezone`: an IANA zone (default: the system's).
- `data_dir`: where rho keeps `rho.db`, `agent/` and `sessions/` (default `$XDG_DATA_HOME/rho/data`, i.e. `~/.local/share/rho/data`).
- `work_dir`: the agent's workspace, with received files in `inbox/` (default `$XDG_DATA_HOME/rho/workspace`).

`~` expands to your home directory; relative paths resolve against the config file's directory. rho creates the data and work directories itself.

### Providers and models

- `[providers.<id>]` with an id pi knows (for example `openrouter`) changes that provider, such as its `base_url`. `[models."<provider>/<model>"]` then only overrides catalog metadata (`context_window`, `vision`).
- `[providers.<id>]` with a new id adds a provider; it needs `api` and `base_url`. pi knows no models for it, so list every model you want to use under `[models."<provider>/<model>"]`; a model that is not listed there cannot be used in a role.

## Web search

- **`web_search(query, max_results?)`** searches using the single provider in `[search] provider`: `brave`, `searxng`, `tavily`, `exa`, `duckduckgo`, or `off` (if `[search]` is absent, `web_search` is off and not registered). One provider is used at a time with no fallback chain; errors go straight to the model.
  - `duckduckgo` needs no key.
  - `brave`, `tavily` and `exa` read their API key from `.env` (defaulting `api_key_env` to `BRAVE_API_KEY`, `TAVILY_API_KEY` or `EXA_API_KEY`); that variable is hidden from the agent's shell.
  - `searxng` takes `base_url = "http://..."` (with JSON search output enabled on the instance).
- **`web_fetch(url, max_chars?)`** fetches any `http://` or `https://` page (including loopback and private addresses) and returns readable text (Markdown for HTML), bounded in download size (2 MiB), time (20 s) and output length (default 20,000, max 50,000 characters). It is registered even when search is `off`.
- Both tools are read-only, never ask for approval, and are available in main sessions, subagents and cron tasks.

## Discord bot

In the Discord developer portal:

1. Create an application and a bot; copy the token into `.env` as `DISCORD_BOT_TOKEN`.
2. Enable the **Message Content** privileged intent.
3. Invite it with the scopes `bot` and `applications.commands`, and the permissions View Channels, Send Messages, Read Message History, Add Reactions, Attach Files.

Only the account in `discord.owner_id` is heard. In DMs every message is handled; in a guild channel only `@mentions` are, unless the channel is listed in `discord.channels`.

## Run

```bash
rho serve                   # add --log-level debug for more output
```

## Terminal

```bash
rho tui
```

`rho tui` gives you the same agent in a terminal. It is a client of a running `rho serve`:

- with a serve running, it attaches to `<data_dir>/rho.sock` and shares that gateway: same commands, same approvals, its own session;
- with none running, it starts a private engine in-process for this terminal and says so. It binds no socket and runs no cron triggers (`/cron` is not registered and the scheduler never starts; entries fire under `rho serve` only). A lock file keeps a `rho serve` out while it runs (see "Sessions").

The socket is owner-only (mode 0600) and takes one client at a time; a second `rho tui` is told so and closes. The terminal has one place, `tui`, and shows one session at a time; `/session load` brings another here. Output produced while no terminal is connected is held (up to 256 frames) and shown when it reconnects.

The screen is drawn in the terminal's own window, so scrollback, selection and copying are the terminal's, and quitting leaves the screen as it is. From the top:

- the messages: `you`, `rho` and system lines, with replies drawn as markdown;
- while a run works, a progress line with a spinner and the latest step (`⏳ Queued.` or `↪️ Steered.` for a moment after a message is queued or steers the run);
- the status line, the only divider: on the left the attached session as `<short>:<title>` (`new session` when there is none), on the right the model, the context used out of the model's window (`12.3k/200k`, `?` when unknown) and the clock;
- the editor, with no border.

In the editor, Enter sends; Shift+Enter, Alt+Enter or Ctrl+J starts a new line; ↑/↓ on the first or last line walk back through what you sent since `rho tui` started; Ctrl+C quits. Typing `/` opens a dropdown of the commands and what they do; after a command and a space it lists completions for the argument, such as session ids and titles. Tab or Enter takes the highlighted item.

An approval prompt is a box above the status line: the tool and the session that raised it, the call, why it was asked (and why the approval model escalated, when it did), what `Always allow` would save, and the buttons `Allow once`, `Allow for session`, `Always allow` and `Deny` (only those the prompt offers). While the editor is empty, ←/→ choose a button and Enter answers. Enter does nothing for half a second after a prompt appears, after Tab moves in, or after the box fits the terminal again, and for 1.2 seconds after you send a message or the editor becomes empty — longer than a keyboard waits before it repeats a held key. Every Enter in that time starts the wait again, so an Enter meant for a message, a second one after sending it, and a held Enter cannot answer. While the editor holds a draft, the keys are the editor's, except Tab: it moves into the box, where ←/→ and Enter work as above, and Esc leaves it. While the draft is a command (it starts with `/`), Tab is the editor's too, and the box says `empty the editor to answer`. While a secret is being asked, the editor's Enter is the secret's, so the box is reached only through Tab, and typing `/` does not open the command dropdown. The box takes no keys while it does not fit in the terminal. A prompt whose text is longer than the box shows is written in full to the messages above when it is shown, and the box ends with `(full text above)`. Prompts wait oldest first, with `1/2` in the corner while more than one waits. `/approval` and `/deny` typed without an id answer the prompt in the box, by its id — but only the prompt that was in the box when you began typing, and only once it has been there for half a second. Otherwise nothing is answered and rho says `The prompt changed while you typed; nothing was answered.`; with no prompt shown it says `Nothing is waiting for approval.`, and with the terminal too narrow to draw the box, `The prompt is not shown; widen the terminal to answer.` Typed with an id, they go to rho as written.

A terminal cannot be handed a file, so `send_file` and received images are named by path instead.

Each session gets a short title from the `title` role after its first run, shown in the status line and stored in `rho.db`. A title that cannot be produced leaves it unset and never delays the reply. While the terminal owns the screen, rho's log lines go to `rho.log` beside `config.toml`.

## Approval

rho asks you before the agent does something risky. `[approval] mode` in `config.toml` sets who decides:

- `ask` (default): rho asks you.
- `auto`: the `approval` role (falls back to `default`) decides; `policy` is extra text it is given. It can approve, deny or escalate to you.

What needs approval:

- a `write` or `edit` outside the workspace;
- a shell command that matches a dangerous pattern: recursive deletion, `chmod 777`, `mkfs`/`dd`, writes into `/etc` or `~/.ssh`, `curl | sh`, killing processes or services, SQL `DROP`/`TRUNCATE`, container rm and prune, and similar;
- an MCP tool that is not read-only, unless its server is in `trusted_mcp`;
- `cron_add` and `cron_control` (a cron entry outlives the run that makes it); a `cron_add` with pre-grants is asked once, never saved as "always", and the prompt lists them;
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

`deny` and `ask` rules match the command as written, after rho strips wrappers (`sudo`, `env`, `timeout`, a leading backslash or absolute path), and also see the commands inside `$(…)`, backticks, `sh -c`, `if`/`while`/`for`/`case` bodies and the command `xargs` runs. They are patterns on text, so a differently spelled command (`git -C . push`, a variable, an alias, a script that runs it) can slip past a deny rule. Approval is not a sandbox (ADR 0002).

"Always allow" saves a rule in `rules.toml` next to `config.toml`. rho rewrites that file whole, so comments in it are lost (keep commented rules in `config.toml`). rho reads it at startup and after its own writes, never because the file changed: a hand edit applies after a restart, and rho will not save to it while it is invalid. rho records every rule it saves in `rho.db`; at startup it logs one warning naming any allow rule in `rules.toml` that it did not save (`rules.toml has allow rules rho did not save: …; they apply, but check they are yours`). A bad file at startup stops `rho serve`.

### Hard limits

- Never run, whatever the mode or rules: `rm -rf` on `/` or `~`, fork bombs, `mkfs` or `dd` on disks, and anything your `deny` rules match.
- Always ask, with only "Allow once" and "Deny" offered: writing **or reading** `config.toml`, `.env` or `rules.toml` (reading one hands the agent every secret in it), **reading** pi's credentials (`<data_dir>/agent/auth.json` and `mcp-auth.json`), **writing** rho's install staging (`<data_dir>/staging`), writing `~/.ssh`, killing rho, and anything your `ask` rules match.

### On Discord

A prompt shows the call, why it needs approval, and four buttons: Allow once, Allow for session, Always allow, Deny. When there is no rule rho could save for the call (for example `find * -delete`, or a command with a `$(…)` substitution), only Allow once and Deny are offered. You can also answer with `/approval [once|session|always]`, or `/deny`. Any other message steers the run and leaves the prompt open. With no answer within `timeout_seconds` the call is denied and the prompt says `⌛ Timed out; not run`. A denied call is not run; the agent is told why and not to work around it.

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

They live in `<data_dir>/agent/`, and you are free to read and edit them; the agent's prompt names their absolute paths so a write lands in the right file. rho condenses a file rather than letting it grow: a write that would push one past its cap is refused before approval, with the cap named, and rho is expected to shorten the file first.

A **snapshot** is what a session sees. It is taken at the session's first run, after a compaction, and after an idle gap longer than `idle_refresh_minutes` — so editing a memory file does not change a session that is already running, which is what makes what rho remembers predictable.

A **nudge** reminds rho, every `nudge_every_turns` turns (default 20), to consider whether anything from the conversation belongs in a memory file.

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

## Cron

rho can be told to do something later, or on a schedule:

- **A task** is a prompt rho runs in a fresh session with the `cron` role. Its reply is posted in the place the entry names.
- **A job** runs a script. Put it in `<data_dir>/cron/scripts/`, or give an absolute path. It runs as rho's user, in the workspace, with a timeout (`cron.job_timeout_seconds`, default 300 s).
- **A reminder** is a job that only prints its text.

```toml
[cron]
enabled             = true
job_timeout_seconds = 300
tick_seconds        = 30
```

Talk to rho about it, or use the command:

- `/cron` lists entries with their next time;
- `/cron add 0 9 * * 1-5 summarise what changed in the repo` creates a task at 09:00 on weekdays;
- `/cron add 2026-11-20 09:00 remember the milk` creates a one-off reminder;
- `/cron pause <id>`, `/cron resume <id>` and `/cron delete <id>` change an entry; the id can be given by its first 8 characters.

The agent has the same power through tools: `cron_add` and `cron_control` (which need approval, as any write does), and `cron_list` and `cron_history` (read only).

**Pre-grants** are allow rules you agreed to when the entry was made; they apply only to that entry's runs. They can raise what an unattended run may do, and they can never override a hard limit. `cron_add` refuses broad ones (a bare `Bash`, `Bash(*)`, a bare `Write`, `Write(/**)`, a wildcard tool name) and a stored one of that shape, or a malformed one, is dropped with a warning when the run starts.

**Output stays out of sessions.** A job's output is posted as a message. It enters a session only when you reply to that message, and then only for that run.

**Unattended runs.** A cron run has its own approval run, separate from your chat in the same place: its pre-grants, prompts and denial count never touch yours, and the reverse. It has nobody watching: in `ask` mode every call that needs approval is denied, and in `auto` mode the approval role decides (an escalation is a denial). A trigger that was interrupted by a restart is recorded as `interrupted` and never retried silently; a repeating entry that missed its time while rho was down records a skip and moves to the next time; a one-off that missed its time fires at startup.

**Scripts are not sandboxed** (ADR 0002). A job has every right rho has.

## Sessions

A session is a conversation with its history; a place (a Discord DM or channel, the terminal) only shows one. A place has at most one *attached* session, the one its messages go to. A session with no place is *detached*: it keeps running, and its reply is posted to its *report place* with a `**<title>** (<short>)` header. Each session has an id; any prefix of at least 4 characters that is unique works wherever an id is asked for.

- `/new` (same as `/session offload`) detaches the current session, running or not, and the next message starts a fresh one.
- `/bg <text>` runs the text in a new background session that reports here.
- `/session list` shows every session with where it is and its state; `/session info <id>` describes one; `/session load <id>` attaches it here (moving it from another place, which is told); `/session redirect <id>` makes it report here; `/session delete <id>` deletes it after a confirmation.
- Detached runs are attended: the same limits apply, but there is no progress display and no typing indicator.
- On Discord, a prompt for approval names its session when it is not the attached one; in the terminal, every prompt names its session. A button answers its own prompt. `/approval [scope] [id]` and `/deny [id]` answer session `<id>`'s oldest prompt; without an id they answer the attached session's (in the terminal, the prompt the popup is showing, and a running subagent's prompts count as its own).
- One engine per data directory: `<data_dir>/rho.lock` holds the owner's pid. `rho serve` refuses to start while a private `rho tui` engine is running (`a private rho tui is running on this data dir (pid <n>)`), and a private engine refuses while serve runs. A lock left by a dead process is replaced.

## Commands

| Command | What it does |
| --- | --- |
| `/new` | Detach this session; the next message starts a fresh one |
| `/bg <text>` | Run this in a background session that reports here |
| `/session list \| info <id> \| load <id> \| offload \| redirect <id> \| delete <id>` | Manage sessions (see "Sessions") |
| `/stop [id]` | Stop the current run, or session `<id>`'s |
| `/queue` (`/q`) | Queue a message for after the current run |
| `/steer` | Steer the current run |
| `/compact` | Compact the session |
| `/model <provider/model>` | Override the model for a place; `/model reset` reverts |
| `/approval [scope] [id]`, `/deny [id]` | Answer an approval prompt |
| `/cron` | Manage scheduled entries |
| `/refresh` | Reload skills and reconnect MCP servers in this session |
| `/skill list \| install <source> \| remove <name>` | Manage installed skills (see "Installing") |
| `/mcp list \| add <name> … \| remove <name>` | Manage MCP servers (see "Installing") |
| `/help` | List the commands |

Run `/help` for the exact list.

## Subagents and plans

The agent can delegate and keep a visible plan; both are tools it calls.

- **`subagent(task, role?)`** runs a self-contained task in a session of its own and returns its final reply. It defaults to the `smol` role and may name any configured role. Its approvals go wherever the parent's go, live: a gated call inside it prompts you in the same place, labelled with its session, and `/new`, `/session load` or `/session redirect` moves the prompt with the parent's. It is attended exactly when the parent is, inherits the parent's pre-grants, has the same run limits counted from its own start, and a stop on the parent stops it. A subagent is never listed in `/session list`, never recalled, cannot spawn subagents or install anything of its own, and its plan lives only as long as it does.
- **`update_plan(steps)`** replaces the session's step list (`pending`, `in_progress` — at most one — or `done`). The plan shows in the progress line (`3/7 <step> · n/max: …`), in `/session info` and in the terminal's status line, and it survives compaction and restarts: it is stored in `rho.db` keyed by the session. Deleting a session deletes its plan.


## Installing skills and MCP servers

The agent can install what it finds (on GitHub, the Claude plugin marketplaces, the skills hubs), and so can you:

- `/skill install <source>` — a git URL (with `#path` to pick one skill of several, or GitHub's `/tree/<ref>/<path>` form), an HTTPS URL of a single `SKILL.md`, or a local path.
- `/mcp add <name> [--env NAME[=value]]… -- <command…>` or `/mcp add <name> <url>` — a server by command or URL. An `env` entry with a value is written as given — a literal value's `$` escaped so pi passes it through, a `!command` left to run at every connect, a `${NAME}` reference left to expand; a bare name is a secret rho asks you for and stores in `.env`, and `mcp.json` refers to it as `${NAME}`.
- `/skill list | remove <name>`, `/mcp list | remove <name>` — what is installed, and taking it out. Removing a server also drops its trust.

Every install is one decision. The source is fetched into a staging directory and nothing from it is executed: only `https://` sources are fetched (across up to 5 redirects), each with a time limit and a size cap (1 MiB / 60 s for a `SKILL.md` URL, 50 MiB / 120 s for git, 50 MiB / 60 s and at most 10,000 entries for a package archive; file names with control characters are refused); a git source is cloned shallowly (`--depth 1`, no hooks, no terminal prompt) and its commit is shown; a `SKILL.md` URL or a local path is taken as it is. `npx`/`uvx` commands are pinned to the version current at install time, and the pinned (or already-versioned) package is fetched (for PyPI, only a release with exactly one wheel, a `none-any` one, or an sdist-only release; the file vetted is named) and vetted like a skill. Vetting is advice and the owner always decides: wherever rho cannot be sure the vetted code is what runs, the prompt says `Vetting: not vetted: <reason>`, never "looks fine". rho reads only the runner's own options before the package (`-y`, `--yes`, `-q`, `--quiet` and one `-p`/`--package` for `npx`; `-q`, `--quiet` and `--from` for `uvx`), and everything from the first positional argument on belongs to the server, so a `--package` after it changes nothing rho vets. Not vetted, with the reason shown: any other option before the package (`--registry`, `--prefix`, `-c`, `--index-url`, `--with`, `--python`, …), a non-registry `--from` or an unresolvable `--package`, a command that names its package with `-p`/`--package`/`--from` (it runs a command chosen apart from its package; the version is still pinned, but nothing is fetched), a PyPI release with several wheels or a platform-specific one, and an npm package with no command `npx` would run (its `bin` string, its only `bin` entry, or the entry named like the package), whose command is named after a shell builtin (`eval`, `exec`, `.`, …), or whose command's file is missing from the package. A plugin's `args` are pinned and vetted as written, never re-split on spaces. A vetting run — a subagent on the `default` role with only `read`, `ls`, `grep` and `find`, each confined to the staging directory — reports what the skill does, what it touches and anything suspicious. rho puts its own risk-ordered list first, so the report cannot hide what will land: the verdict, `!command`s that run at connect, `$`/`${…}` references, command or URL, environment/header entries, scripts, skipped parts, and a file summary of up to 20 files (`.git/` excluded); when a list or report is longer than the compact prompt, the full list is posted before it (on Discord as up to five code-block messages, or past that as one message, `Full list attached.`, with the list as `install-list.txt`; in the terminal as system lines) and the prompt ends with `(full list above)`. The compact prompt stays within 1800 characters whatever the source holds, counting every backtick as two (Discord's fence escaping can double them; past its 2000-character limit Discord cuts the report, never `Coverage:` or the tag): the source is cut to 200 characters, and each category of rho's list (`!command`s, `$` references, commands, env entries, scripts) shows its first entries and then `+ N more … (full list above)`. A server name is letters, digits, `_` and `-`, at most 64 characters. It offers **Allow once** and **Deny** only, asks even in `auto` mode, and no rule or grant answers it; a deny, a timeout after `[approval] timeout_seconds`, a stop or an error installs nothing and the staging directory is removed. A `dangerous` verdict is shown prominently but does not block — vetting is advice, not a guarantee (ADR 0002). After an MCP server installs, a second question asks whether to trust it: only "Allow once" adds it to `[approval] trusted_mcp`, and any other answer drops any stale trust; until trusted, its tools ask like any untrusted server's. Every stdio server rho writes launches through a hidden `rho mcp-exec` wrapper that passes only a safe OS allowlist (`PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LANGUAGE`, `LC_*`, `TERM`, `TMPDIR`, `TZ`, `XDG_*`) and the server's own declared `env` names (existing `mcp.json` entries stay untouched). rho always wraps what it writes, even a command that already is its own launch line, so an entry cannot choose its own `--keep`: the outer wrapper's filter runs first. `/mcp list` peels only rho's outermost wrapper and shows the names it keeps, as `<command> (keeps: A, B)`; an inner `mcp-exec --keep …` is shown as written. Run from source, the wrapper starts bun with `--config=/dev/null --no-env-file`, so a `bunfig.toml` or `.env` in the server's directory is never read. A Claude plugin reduces to its skills, its servers (allowing only `command`, `args`, `env`, `url`, and `headers` — any other field, an `env` name that is not an environment variable name (`^[A-Z_][A-Z0-9_]*$`) or a header name that is not an HTTP token refuses the install, `$` in literal headers is escaped like env, and plugin `npx`/`uvx` servers are pinned and vetted or marked `not pinned, not vetted`) and the files under it; its commands, agents and hooks are dropped and named in rho's list, and each of its servers gets the same trust question after the skill installs.

Secrets and server-name collisions are checked before anything is fetched or asked, and the secret names again just before `.env` is written, so two installs cannot both claim one; a name `rho mcp-exec` passes to every server (the allowlist, `LC_*`, `XDG_*`) is refused. Secrets go through your platform's own input — a masked field in the terminal that draws the value as bullets, never echoing it, and a button-and-modal on Discord — into `.env` beside the config (written through a 0600 temporary file and a rename, keeping your other lines, blank ones and line endings included) and, once the rename succeeds, rho's own environment; `mcp.json` refers to them as `${NAME}`. A secret not entered within `[approval] timeout_seconds` — or asked while no terminal is connected — writes nothing. Secrets never enter the model's context, and the agent's shell does not see them.

After an install, `/refresh` reloads skills and reconnects MCP servers in the current session (it waits for a running turn to end); other sessions pick them up when they are next opened. An install is the owner's decision alone: the tools ask you even in `auto` mode, no rule or grant covers them, and an unattended run (a cron task) is denied before anything is fetched. The agent also cannot write its way around it: a write anywhere in the agent dir (except the two memory files), any read or write of `mcp.json`, a read of `auth.json` or `mcp-auth.json`, a write to `<data_dir>/staging`, and a write to `~/.agents` (which other agents load skills from) always ask, once-only. rho loads skills only from its own `<data_dir>/agent/skills/`, never from `~/.agents/skills` (which other agents share), and the agent is told that directory's path.

## Security

rho does not sandbox anything. The agent's shell commands and MCP servers run with every right of the Linux user rho runs as. Run rho as a dedicated user, on a machine you are prepared to have the agent use freely.

The agent's shell does not see the values in `.env`: rho removes every variable `.env` defines, every provider's `api_key_env`, the variable pi reads each provider's key from, and `discord.token_env` from the environment of the commands the agent runs (and the stdio MCP servers rho writes receive only the OS allowlist and their declared `env` names via `rho mcp-exec`, which refuses any `--keep` name that is not an environment variable name and, run from source, reads no `bunfig.toml` or `.env` from the server's directory; every server rho writes is wrapped, even one already on rho's launch line). The agent's shell also loses `RHO_CODING_AGENT_DIR`, `PI_CODING_AGENT_DIR` and `PI_PACKAGE_DIR`, which rho sets for pi in its own process, and the shell rules read `$PI_CODING_AGENT_DIR`/`$RHO_CODING_AGENT_DIR` (braced too) as the agent dir, as they read `$HOME`. A script that needs one must be given it explicitly. rho itself still reads them. A session also loads no pi extensions, skills or prompt templates from the workspace (`<workspace>/.pi`) or from `~/.agents/skills`; only the agent dir's resources load.
