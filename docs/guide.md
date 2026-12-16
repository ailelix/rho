# Guide
How rho's ideas and terms fit together

## Sessions

A session is one conversation. Each chat (a DM, channel, thread, the TUI or the web chat) shows one session at a time, and you can switch, move or background them

```text
/new                start a fresh session
/bg <text>          run something in a background session that reports here
/resume [id]        list recent sessions, or load one here
/session list | info <id> | load <id> | redirect <id> | delete <id>
```

## Memory

rho keeps long-term memory in two places under `<data_dir>/agent/`:

- **The two memory files**, loaded whole into every session's system prompt, for things that apply to almost any conversation:
  - `MEMORY.md` (8 KB): rho's own habits and cross-cutting lessons
  - `USER.md` (4 KB): who you are, how you like answers, standing preferences
- **Linked notes** (`memory/<slug>.md`, 2 KB each by default), for facts about one particular thing (a machine, a project, a person, a trip, or distilled points from material you sent):

```markdown
---
keywords: [NAS, 服务器, 显卡, GPU, 2080Ti, 显存, VRAM, 22G, 内存, RAM, 本地模型, 自部署, LLM]
---
# NAS

(2026-11-02) Arch Linux, RTX 2080Ti modded to 22G, 32G RAM, Ryzen 5800X.
(2026-11-02) Related: [[homelab]]
```

- **Keyword recall**: on each of your messages (and on scheduled task prompts), rho matches your words against every note's `keywords` — case-insensitively and with full-width letters and digits treated as half-width, as substrings for CJK keywords and at token starts for ASCII keywords — and attaches up to `inject_max_notes` (5) notes within `inject_max_bytes` (4000 bytes) as silent background context. A keyword that appears in at least 3 notes and more than `generic_share` (10%) of all notes is marked **generic** and cannot trigger recall on its own. With `[runs] progress = "detailed"`, the progress message shows which notes were attached, e.g. `🧠 recall: nas, homelab`.
- **Links and search**: notes link to each other with `[[slug]]`, and rho computes backlinks automatically. When automatic recall misses something, the `memory_search` tool searches notes (with their links and backlinks) first and past session transcripts second.
- **Expiry and nightly upkeep**: a fact that stops being true on a known date carries `until YYYY-MM-DD`, e.g. `(2026-12-03, until 2026-12-15)`. Every night, upkeep deletes expired lines and empty notes in code, moves topic-specific details out of `MEMORY.md` and `USER.md` into notes, merges duplicates, splits oversized notes, fixes dangling links, and refines keywords.

You can read, search, edit, and delete both the files and the notes in the WebUI's top-level **Memory** page.

```toml
[memory]
enabled = true
```

## Soul

`<data_dir>/agent/SOUL.md` sets who rho is and how it talks  
Write it yourself and rho follows it as your own instructions

## Skills

Skills live under `<data_dir>/agent/skills/<name>/SKILL.md` and hold repeatable ways of doing things, separate from memory.

```text
/learn [focus]      turn what worked in this session into a skill (or update an existing one)
```

- `/learn` runs after any active run in the session to capture the steps, tools, and pitfalls into a skill (or update an existing one), then reloads skills so it is ready at once
- Skill writes go through ordinary write/edit approval; nightly upkeep maintains memory only and leaves skills alone

## Cron

rho can do things later or on a schedule: run a prompt, run a script, or just remind you  
Ask rho in chat, or use the command:

```text
/cron list
/cron add 0 9 * * 1-5 summarise what changed in the repo
/cron add 2026-11-20 09:00 remember the milk
/cron add webhook summarise this build event
/cron token <id>
/cron pause | resume | delete <id>
```

A scheduled or webhook-triggered task can also pause to ask for your approval — see [Approval](#approval).

### Webhook triggers

Any cron entry (`task`, `job`, or `watch`) can use `"webhook"` as its schedule instead of a time. Creating or switching an entry to `webhook` prints its URL path (`POST /hook/<id>`) and a one-time token; `/cron token <id>` (or **Reset token** in the WebUI) replaces it.

Webhook payloads are external data, never your own words or instructions:
- **task:** appends the payload after a `[Webhook payload: external data, not the owner's words]` boundary; approvals and memory recall still judge only against the entry's own prompt.
- **job:** pipes the payload to `stdin` with `RHO_TRIGGER=webhook` in the environment (`RHO_TRIGGER=manual` on a manual run).
- **watch:** has no gate and triages each payload as one item; `dedup` is on by default (skipping identical payloads within 10 minutes).

```bash
# Task (Bearer token)
curl -X POST http://127.0.0.1:7300/hook/<task-id> \
  -H "Authorization: Bearer <token>" \
  -d '{"repo":"rho","ref":"main"}'

# Job (Basic auth password form; payload arrives on stdin)
curl -X POST http://127.0.0.1:7300/hook/<job-id> \
  -u "webhook:<token>" \
  -d "deploy-prod"

# Watch (query token form for clients without custom headers)
curl -X POST "http://127.0.0.1:7300/hook/<watch-id>?token=<token>" \
  -d "Motion detected at front door"
```

## Watch

A Watch is a cron entry that checks something for you and tells you only when it changes. It runs no agent: a **gate** (a fixed MCP call or a script) produces items, rho drops the ones it has already seen, and a small model call (**triage**, on the `smol` role by default) follows your instructions for that watch (its `criteria`, e.g. "only interview invites and rejections" or "relay everything to me") to decide which new items to tell you about and how, using `USER.md` as background

```text
Ask rho: "watch my bank mail and tell me when money moves"
```

- A watch needs a place: by default the home channel of the platform where you created it; from the WebUI or TUI you must name one
- An MCP gate is one tool call with fixed arguments; a script gate runs a script under `cron/scripts` like a job, and creating or changing it asks once, like a job
- Only items your instructions say you should hear about are posted. The notice gives each one the way you asked: a one-line summary by default, the content itself if you asked for it to be relayed; the raw items wait for your next message there as quoted context, never as your own words
- A gate that starts failing notifies once and again when it recovers; a triage failure retries the same items next check
- `watch_history` reads what the watches saw, and every triage call is counted under the `watch` usage source

## Activity

The WebUI's **Activity** page is rho's record of what it did. Each **run** gets a row: a chat message, a cron task, a job trigger, a Watch check with new items or a failure, a subagent, a goal round, a resumed run, an A2A peer request, or a memory upkeep pass.

- Pinned at the top: **Running now** (stop it from here) and **Waiting for you** (pending approvals, and runs whose steps were skipped because you were away until they are dismissed)
- Below, a timeline newest first, filterable by kind and place; a cron entry links straight to its own rows
- A run opens to its trigger, tool calls, **approval records** (who decided and why), skipped steps, and **undo records** you can revert (force, when the file changed since)
- Every call that needed approval is recorded; calls the policy simply allowed are not
- Tokens and cost come from the usage ledger, joined to the run

Runs are kept for 90 days; approval records and Watch history for 30. The nightly upkeep prunes them in code, not with a model call. Activity is read-mostly: stop, answer, undo and open the session, but it never re-runs a past run.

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

A cron task asks you as a conversation does. The prompt goes to the entry's place and to Activity's "Waiting for you", labelled with the entry's name. Answer with the buttons, Activity, or `/approval` / `/deny` in that place. It waits `cron_timeout_seconds` (12 hours by default); while it waits the task holds, and later timed triggers of that entry are skipped.

```text
/approval [once|session|always] [id]   approve the pending call
/deny [id]                             deny it
/undo                                   revert this session's latest file write
/undo list | <id> | <id> force          other records, one record, or override a changed file
```

## Voice

When `[speech.stt]` is set, voice messages on Telegram, Discord, Matrix, and QQ are saved to `inbox/` and transcribed into `[Voice message] <transcript>`, so rho treats your spoken words like typed text. Ordinary audio and video files (a forwarded MP3, a meeting recording) are saved without transcription: rho transcribes one with the `transcribe(path)` tool when it needs the content, and treats the text as the recording's, not as your words. A long transcript is cut in the tool result and saved whole beside the file as `<file>.txt`; files over 100 MB are refused.

When `[speech.tts]` is set, rho gets the `speak(text)` tool to send a short spoken reply in addition to its written answer (played as a voice note on Telegram, and as an `.ogg` audio file elsewhere). Both directions support any OpenAI-compatible server or ElevenLabs.
