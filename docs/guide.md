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

## Approval

rho asks before the agent does something risky. In `ask` mode you get a prompt with buttons; in `auto` mode a separate approval model decides, and asks you when a call both matters and is unclear

- Work in `/tmp` or `$TMPDIR` is scratch, and a `write` or `edit` is undone with `/undo`; neither is a risk by itself
- Irreversible or outward-facing effects, such as sending, publishing, paying, or deleting data that cannot be recovered, are denied when they clearly exceed the task
- rho's own config, `~/.ssh`, and credential files always ask

If you step away and a prompt times out, rho skips that step instead of retrying, skips later prompts in the same run, and lists what it skipped at the end of the reply. Your next message clears that state

```text
/approval [once|session|always] [id]   approve the pending call
/deny [id]                             deny it
/undo                                   revert this session's latest file write
/undo list | <id> | <id> force          other records, one record, or override a changed file
```
