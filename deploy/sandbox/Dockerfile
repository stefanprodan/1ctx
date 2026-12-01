# syntax=docker/dockerfile:1
# check=error=true

# The 1ctx shell image, one target per variant, each the published base
# (base/Dockerfile) plus copied layers:
#
# python:  the base as it is: Python and uv, the shell tools, git,
#          ripgrep, jq and yq
# bun:     the base and Bun, with node and npx running on Bun
# go:      the base's cc image (gcc, g++, pkg-config) and Go with cgo
# rust:    the base's cc image and Rust stable through rustup
#
# No RUN runs on the target platform, so one runner builds both
# platforms without emulation; a command belongs in base/Dockerfile.

# The base by tag and digest, so Dependabot bumps the digest through a
# pull request and a moved tag changes nothing until it merges
FROM ghcr.io/stefanprodan/1ctx-shell-base:trixie@sha256:eb5479dbc6f8a5cebf392a2271924b0734bb92962e84e7aad6104bef289b954e AS base
FROM ghcr.io/stefanprodan/1ctx-shell-base:trixie-cc@sha256:c47f6d5a633ea9461b43890724d49ffbf2af7799d6810da94e03247945cc318c AS cc

# Bun, Go and Rust come from their official images, pinned by digest,
# so Dependabot bumps them. Bun is the root Dockerfile's, and Rust the
# base's ripgrep build's.
FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS bundist
FROM golang:1.27.4-trixie@sha256:430985542100b871e108ccc00e8dcc5eef08ca14ee5825e98ebf563d8ffec4ee AS godist
FROM rust:1.100.0-slim-trixie@sha256:24516ae4487ab804e3db145c93f7240e58e225587ab9b7c62ea31a218727bf67 AS rustdist

# node and npx run on Bun, so npm CLIs and #!/usr/bin/env node scripts
# work. Bun is bunx only when called by that name, so npx is a wrapper.
# Made on the build platform: links and a script are the same on both.
FROM --platform=$BUILDPLATFORM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS bunlinks
RUN mkdir /out \
 && ln -s bun /out/bunx \
 && ln -s bun /out/node \
 && printf '#!/bin/sh\nexec /usr/local/bin/bun x "$@"\n' > /out/npx \
 && chmod 0755 /out/npx

FROM base AS python

FROM base AS bun
COPY --from=bundist /usr/local/bin/bun /usr/local/bin/bun
COPY --from=bunlinks /out/ /usr/local/bin/

FROM cc AS go
COPY --from=godist /usr/local/go /usr/local/go

# The toolchain lives in HOME, the container's own disk, owned by the
# sandbox user: /usr is read-only in a sandbox, and cargo and rustup
# write their caches and added targets beside it. rustup finds it by
# RUSTUP_HOME, so the image's /usr/local copy runs from here.
FROM cc AS rust
COPY --from=rustdist --chown=sandbox:sandbox /usr/local/rustup /opt/home/.rustup
COPY --from=rustdist --chown=sandbox:sandbox /usr/local/cargo /opt/home/.cargo
