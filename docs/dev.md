# Development

Requires Bun 1.4.4 (pinned in `package.json`)

```bash
bun install
RHO_CONFIG=./config.toml bun src/main.ts serve   # run from source
```

Under `bun`, "next to the executable" means next to Bun, so point `RHO_CONFIG` at a config. `config.toml` and `.env` in the repo root are gitignored

## Checks

```bash
bun test            # unit and integration tests
bun run check       # typecheck
bun run check:pi    # the pi internals rho relies on; run after bumping pi
```

`test/architecture.test.ts` enforces the module layering under `src/` and forbids import cycles. A new top-level module needs a layer there

## Build

```bash
bun run build                            # dist/rho-linux-x64
TARGET=bun-linux-arm64 bun run build     # another target
bun run build:all                        # every release target, plus tarballs
bun scripts/notices.ts                   # only dist/THIRD_PARTY_NOTICES.md
```

Every build writes `dist/THIRD_PARTY_NOTICES.md`, the licenses of everything bundled into the executable. Attach it to each release

The build also builds the WebUI (Svelte + Vite in `web/`) and embeds it into `src/web/assets.generated.ts`. After changing `web/src`, run `bun run build:web` and commit the regenerated files (`web/static` and `src/web/assets.generated.ts`)

## Packaging

- `Dockerfile`, `flake.nix` (with `packaging/nix/package.nix`) and `packaging/arch/PKGBUILD` all build with `bun build.ts --no-web`, which uses the committed WebUI instead of running Vite
- After `bun.lock` changes, update the Nix dependency hash: set `outputHash = lib.fakeHash` in `packaging/nix/package.nix`, run `nix build`, and copy the hash it reports
- Bump `pkgver` in the PKGBUILD with each release

## Layout

| Path | What lives there |
| --- | --- |
| `src/app` | `serve` and `tui` wiring |
| `src/engine` | the pi agent session, system prompt, subagents |
| `src/gateway` | router, sessions, commands |
| `src/platforms` | Discord, Telegram, Slack, Matrix |
| `src/approval` | rules, shell analysis, approval models |
| `src/memory`, `src/cron`, `src/reflect` | the features in [guide.md](guide.md) |
| `src/install`, `src/mcp`, `src/search` | skills, MCP servers, web tools |
| `src/config`, `src/setup` | config loading and the `rho setup` wizard |
| `src/web`, `web/` | WebUI server and frontend |
