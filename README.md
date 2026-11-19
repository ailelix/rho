# rho

A personal agent gateway built on the pi SDK. One compiled executable; Discord is the first platform.

## Install

Download the `rho` binary for your platform from the releases page and put it on your `PATH`, or build from source (needs Bun 1.4.4):

```bash
bun install
bun run build        # writes the executable to dist/
```

## Set up `RHO_HOME`

rho keeps everything in `RHO_HOME` (default `~/.rho`):

- `rho.toml`: configuration. Start from `example.toml` and set `discord.owner_id` and your roles.
- `.env`: secrets, for example `DISCORD_BOT_TOKEN=...` and your model provider's key (`OPENROUTER_API_KEY=...`, etc.).

rho creates `agent/`, `sessions/`, `workspace/` and `rho.db` itself.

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
