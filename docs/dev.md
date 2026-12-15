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

Every build writes `dist/THIRD_PARTY_NOTICES.md`, the licenses of everything bundled into the executable. The release workflow attaches it to each release

The build also builds the WebUI (Svelte + Vite in `web/`) and embeds it into `src/web/assets.generated.ts`. After changing `web/src`, run `bun run build:web` and commit the regenerated files (`web/static` and `src/web/assets.generated.ts`)

## Packaging

- `Dockerfile`, `flake.nix` (with `packaging/nix/package.nix`) and `packaging/arch/PKGBUILD` all build with `bun build.ts --no-web`, which uses the committed WebUI instead of running Vite
- After `bun.lock` changes, update the Nix dependency hash: set `outputHash = lib.fakeHash` in `packaging/nix/package.nix`, run `nix build`, and copy the hash it reports. The Nix workflow builds the flake whenever `bun.lock` or the Nix files change, so a stale hash fails there too
- Bump `pkgver` in the PKGBUILD with each release

## CI and releases

- `.github/workflows/ci.yml` runs on every push to `main` and every pull request: typecheck, `check:pi`, tests, a build, and a check that the committed WebUI assets match `web/src`
- `.github/workflows/release.yml` runs when a `v*` tag is pushed. It checks the tag against `package.json` and `pkg/package.json`, runs the tests, builds every target and publishes a GitHub release with the tarballs, `THIRD_PARTY_NOTICES.md` and `SHA256SUMS`. It then pushes the Docker image to `ghcr.io/ailelix/rho` for amd64 and arm64, tagged with the version, `major.minor` and `latest` (a pre-release gets only its version)

To release, bump the version in `package.json`, `pkg/package.json` and the PKGBUILD, commit, then push an annotated tag. Its message becomes the release notes (a bare `-m v0.2.0` falls back to GitHub's generated notes), and a tag with a hyphen such as `v0.2.0-rc.1` is marked a pre-release:

```bash
git tag -a v0.2.0 -F notes.md
git push origin main v0.2.0
```

## Layout

| Path | What lives there |
| --- | --- |
| `src/app` | `serve` and `tui` wiring |
| `src/engine` | the pi agent session, system prompt, subagents |
| `src/gateway` | router, sessions, commands |
| `src/platforms` | Discord, Telegram, Slack, Matrix, QQ |
| `src/approval` | rules, shell analysis, approval models |
| `src/memory`, `src/cron`, `src/reflect` | the features in [guide.md](guide.md) |
| `src/install`, `src/mcp`, `src/search` | skills, MCP servers, web tools |
| `src/config`, `src/setup` | config loading and the `rho setup` wizard |
| `src/web`, `web/` | WebUI server and frontend |
