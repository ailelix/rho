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

## Commands (v1)

`/new`, `/stop`, `/queue` (`/q`), `/steer`, `/compact`, `/model`, `/help`. Run `/help` for the exact list. `/model <provider/model>` overrides the model for a place; `/model reset` reverts.

## Security

rho does not sandbox anything. The agent's shell commands and MCP servers run with every right of the Linux user rho runs as. Run rho as a dedicated user, on a machine you are prepared to have the agent use freely.
