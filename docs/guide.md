# Guide
Here are some explanations of ideas & terms in rho

## Sessions

A session is one conversation. Each chat (a DM, channel, thread, the TUI or the web chat) shows one session at a time, and you can switch, move or background them

```text
/new                start a fresh session
/bg <text>          run something in a background session that reports here
/resume [id]        list recent sessions, or load one here
/session list | info <id> | load <id> | redirect <id> | delete <id>
```

## Memory

rho keeps long-term memory in two markdown files under `<data_dir>/agent/`:

- `MEMORY.md`: rho's own notes
- `USER.md`: what rho knows about you

rho writes them as it goes, tidies them up every night, and can search past sessions when it needs to  
You can read and edit both files yourself

```toml
[memory]
enabled = true
```

## Soul

`<data_dir>/agent/SOUL.md` sets who rho is and how it talks  
Write it yourself and rho follows it as your own instructions

## Cron

rho can do things later or on a schedule: run a prompt, run a script, or just remind you  
Ask rho in chat, or use the command:

```text
/cron list
/cron add 0 9 * * 1-5 summarise what changed in the repo
/cron add 2026-11-20 09:00 remember the milk
/cron pause | resume | delete <id>
```

## Reflect

Inspired by "advisor" in [Oh My Pi](https://omp.sh/)  
A second model reads each reply before it is sent and checks whether it answers you and matches what the tools actually did. If something is off, the main model revises the reply

Turn it on by setting the `reflect` role:

```toml
[roles]
reflect = "anthropic/claude-opus-5-5"
```
