# syntax=docker/dockerfile:1

# The build stage runs natively and cross-compiles: Bun builds an arm64 executable on x64 without emulation.
FROM --platform=$BUILDPLATFORM oven/bun:1.4.4 AS build
WORKDIR /src
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts --no-progress
COPY . .
ARG TARGETARCH
RUN target=$([ "$TARGETARCH" = arm64 ] && echo arm64 || echo x64) \
 && bun scripts/check-pi.ts \
 && TARGET=bun-linux-$target bun build.ts --no-web \
 && cp dist/rho-linux-$target /rho

# The agent works inside this image, so it carries the everyday tools it reaches for:
# shells and coreutils, git and ssh, search tools, archives, Python with uv, Node with npm, and a compiler.
FROM debian:trixie-slim
ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bash ca-certificates tzdata locales sudo tini procps psmisc less file tree \
      curl wget git openssh-client gnupg \
      jq ripgrep fd-find sqlite3 \
      unzip zip xz-utils bzip2 \
      python3 python3-pip python3-venv nodejs npm build-essential \
 && ln -s /usr/bin/fdfind /usr/local/bin/fd \
 && rm -rf /var/lib/apt/lists/*
COPY --from=ghcr.io/astral-sh/uv:latest /uv /uvx /usr/local/bin/

RUN useradd -m -s /bin/bash rho \
 && echo 'rho ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/rho \
 && chmod 0440 /etc/sudoers.d/rho
COPY --from=build /rho /usr/local/bin/rho
COPY --from=build /src/LICENSE /src/dist/THIRD_PARTY_NOTICES.md /src/example.toml /usr/share/doc/rho/

USER rho
WORKDIR /home/rho
ENV LANG=C.UTF-8 \
    RHO_RESTART=exit
EXPOSE 7300
ENTRYPOINT ["tini", "--", "rho"]
CMD ["serve"]
