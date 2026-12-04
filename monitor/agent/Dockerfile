# Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
#
# ghcr.io/brainwires/fleet-agent: fleet-agent, compiled, for watching a Linux host from a container
# (docs/monitor-agent.md, "Docker"). Build from the repository root:
#
#   docker build -f monitor/agent/Dockerfile -t fleet-agent .
#   docker run -d --name fleet-agent --restart unless-stopped --pid host --network host \
#     -v /:/host:ro -v fleet-agent:/var/lib/fleet-agent \
#     fleet-agent --root /host --hub https://monitor.example.com --join fj_…
#
# Options alone mean `fleet-agent run …` (docker-entrypoint.sh): it joins on the first start when the
# state volume has no finished join, then runs. It runs as root in the container so it can read the
# host's /proc through /host (the mount is read-only); its identity lives in /var/lib/fleet-agent.
# The binary is cross-compiled on the build platform, so a multi-arch build runs nothing under
# emulation.

ARG DENO_IMAGE=denoland/deno:2.9.8@sha256:a0d88a7fcbd44f062cba2748e19df67d30290ad12aa203c7c1e0b12462c483f0

FROM --platform=$BUILDPLATFORM ${DENO_IMAGE} AS build
ARG TARGETARCH
WORKDIR /src
COPY deno.json ./
COPY monitor/ monitor/
RUN case "$TARGETARCH" in \
      amd64) target=x86_64-unknown-linux-gnu ;; \
      arm64) target=aarch64-unknown-linux-gnu ;; \
      *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac \
    && sh monitor/compile.sh agent "$target" /out/fleet-agent \
    && mkdir -p /out/state

FROM ${DENO_IMAGE}
ARG VERSION=dev
LABEL org.opencontainers.image.title="fleet-agent" \
      org.opencontainers.image.description="Fleet Monitor's monitor-only agent" \
      org.opencontainers.image.source="https://github.com/Brainwires/fleet" \
      org.opencontainers.image.licenses="MIT OR Apache-2.0" \
      org.opencontainers.image.version="${VERSION}"
COPY --from=build /out/fleet-agent /usr/local/bin/fleet-agent
COPY --chmod=755 monitor/agent/docker-entrypoint.sh /usr/local/bin/fleet-agent-entrypoint
COPY --from=build /out/state /var/lib/fleet-agent
VOLUME /var/lib/fleet-agent
# -s: with --pid host tini isn't PID 1, so it registers as a subreaper.
ENTRYPOINT ["/tini", "-s", "--", "fleet-agent-entrypoint"]
CMD ["run"]
