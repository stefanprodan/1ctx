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
FROM ghcr.io/stefanprodan/1ctx-shell-base:trixie@sha256:1d8835e7c7e44838a5b147ed4251be7a14b1efd72f344f8f9afcf492dcea0a74 AS base
FROM ghcr.io/stefanprodan/1ctx-shell-base:trixie-cc@sha256:6da2535df6cb0588bc17e2719a775b924488abddd3c4933ff1a27149b9c59b1c AS cc

# Bun, Go and Rust come from their official images, pinned by digest,
# so Dependabot bumps them. Bun is the root Dockerfile's, and Rust the
# base's ripgrep build's.
FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS bundist
FROM golang:1.27.5-trixie@sha256:0927a69e8e51ee2a7c8a9eebd81faf0dc9b363f3192a7e84f8c9b41635565f3c AS godist
FROM rust:1.100.1-slim-trixie@sha256:391b75c3f92c9be38199a8c5b93a4e05394f1b33e288aac99f327706f918a578 AS rustdist

# node and npx run on Bun, so npm CLIs and #!/usr/bin/env node scripts
# work. Bun is bunx only when called by that name, so npx is a wrapper.
# Made on the build platform: links and a script are the same on both.
FROM --platform=$BUILDPLATFORM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS bunlinks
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
