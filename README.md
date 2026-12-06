# rho

![rho logo](./assets/logo.svg)

A personal general-purpose agent harness built with [pi](https://pi.dev/), featuring simplicity

## Declaration
I really want to let you know that rho is not *original*  
By that I mean I borrowed a lot of good practices & ideas from other harnesses

rho is mainly inspired by:
- [Hermes Agent](https://hermes-agent.nousresearch.com/)
- [OpenClaw](https://openclaw.ai/)
- [Oh My Pi](https://omp.sh/)

Another thing is that rho basically **does not** take any care of security (as intended)  
You should take care of that or trust LLM

## What it does

- Runs one owner's agent across Discord, Telegram, Slack, Matrix, A2A, the TUI and a WebUI, each chat a session you can move between them
- Keeps long-term memory in `MEMORY.md`, `USER.md`, and linked notes under `memory/`, recalling matching notes by keyword with a nightly upkeep task that maintains them and deletes expired facts
- Schedules prompts, scripts and **watches**: a watch polls a gate (an MCP call or a script) and reports only important new items, through a tool-less triage model call
- Asks before risky work, with an approval model in auto mode, and records writes for `/undo`
- Shows what rho did in the WebUI's **Activity** page: runs, approvals, skipped steps and undo records, with stop, answer, undo and open-session actions

## Quick Start
Download release and you are good to go
Or build from source:

```bash
bun install
bun run build        # build the executable to dist/
bun run build:all    # build for all targets and packaging
```

Or run it in Docker (the image comes with git, Python, Node and other everyday tools for the agent):

```bash
docker run -it --rm -v rho:/home/rho ghcr.io/ailelix/rho setup    # first run: write the config
docker run -d --name rho --network host --restart unless-stopped -v rho:/home/rho ghcr.io/ailelix/rho
```

The image is published for amd64 and arm64 with each release; `docker build -t rho .` builds it locally

> `--network host` keeps the WebUI at `127.0.0.1:7300`; everything rho keeps lives in the `rho` volume. The image sets `RHO_RESTART=exit`, so WebUI restarts exit cleanly and rely on `--restart unless-stopped` to bring the container back up

Nix: `nix run github:ailelix/rho`  
Arch Linux: `makepkg -si` in `packaging/arch`

## Configuration

> You can also config rho in the webui  
> For more information, refer to example.toml

rho reads `config.toml` from the file named by the `RHO_CONFIG` environment variable when it is set. Otherwise it uses the first of these that exists:

1. `config.toml` next to the `rho` executable;
2. `$XDG_CONFIG_HOME/rho/config.toml` (e.g. `~/.config/rho/config.toml`).

See [Configuration Guide](docs/config.md)

## Run

```bash
rho serve
```

### TUI

```bash
rho tui
```

`rho tui` gives you the same agent in a terminal. It is a client of a running `rho serve`:

- with a serve running, it attaches to `<data_dir>/rho.sock` and shares that gateway: same commands, same approvals, its own session;
- with none running, it starts a private engine in-process for this terminal and says so. It binds no socket and runs no cron triggers (`/cron` is unavailable and the scheduler does not start). A lock file keeps a `rho serve` out while it runs

> The socket is owner-only and takes one client at a time.

## Commands

Send these in any chat; `/help` lists them all.

```text
/stop [id]        stop a run
/steer <text>     redirect the current run
/queue <text>     run this after the current run
/new              start a fresh session
/bg <text>        run in a background session
/resume [id]      list or load a recent session
/session ...      inspect, move, or delete sessions
/model [ref]      show or switch the model
/approval [...]   approve the pending call
/deny [id]        deny the pending call
/undo ...         revert a recorded file write
/cron ...         schedule work
/compact          compact the context
/status           what rho is doing
/context          context window use
/help             list every command
```

## Docs

- [Configuration Guide](docs/config.md)
- [Usage Guide](docs/guide.md)
- [Development](docs/dev.md)
