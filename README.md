# rho

A personal agent gateway built on the pi SDK. One compiled executable; Discord is the first platform.

## Install

Download the `rho` binary for your platform from the releases page and put it on your `PATH`, or build from source (needs Bun 1.4.4):

```bash
bun install
bun run build        # writes the executable to dist/
```

## Set up the config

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

## Approval

rho asks you before the agent does something risky. `[approval] mode` in `config.toml` sets who decides:

- `ask` (default): rho asks you.
- `auto`: the `approval` role (falls back to `default`) decides; `policy` is extra text it is given. It can approve, deny or escalate to you.

What needs approval:

- a `write` or `edit` outside the workspace;
- a shell command that matches a dangerous pattern: recursive deletion, `chmod 777`, `mkfs`/`dd`, writes into `/etc` or `~/.ssh`, `curl | sh`, killing processes or services, SQL `DROP`/`TRUNCATE`, container rm and prune, and similar;
- an MCP tool that is not read-only, unless its server is in `trusted_mcp`;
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

"Always allow" saves a rule in `rules.toml` next to `config.toml`. rho rewrites that file whole, so comments in it are lost (keep commented rules in `config.toml`). It is re-read when it changes; a bad hand edit keeps the last good rules and logs a warning, a bad file at startup stops `rho serve`, and rho will not save to it while it is invalid.

### Hard limits

- Never run, whatever the mode or rules: `rm -rf` on `/` or `~`, fork bombs, `mkfs` or `dd` on disks, and anything your `deny` rules match.
- Always ask, with only "Allow once" and "Deny" offered: writing `config.toml`, `.env` or `rules.toml`, writing `~/.ssh`, killing rho, and anything your `ask` rules match.

### On Discord

A prompt shows the call, why it needs approval, and four buttons: Allow once, Allow for session, Always allow, Deny. You can also answer with `/approval [once|session|always]`, `/deny`, or a plain yes or no (`yes`, `ok`, `好`, `no`, `不行`, ...). Any other message steers the run and leaves the prompt open. With no answer within `timeout_seconds` the call is denied and the prompt says `⌛ Timed out; not run`. A denied call is not run; the agent is told why and not to work around it.

Approval is not a sandbox (ADR 0002): it catches common mistakes, not a determined or injected agent. You are responsible for the security of the machine rho runs on.

## Commands (v1)

`/new`, `/stop`, `/queue` (`/q`), `/steer`, `/compact`, `/model`, `/approval`, `/deny`, `/help`. Run `/help` for the exact list. `/model <provider/model>` overrides the model for a place; `/model reset` reverts.

## Security

rho does not sandbox anything. The agent's shell commands and MCP servers run with every right of the Linux user rho runs as. Run rho as a dedicated user, on a machine you are prepared to have the agent use freely.
