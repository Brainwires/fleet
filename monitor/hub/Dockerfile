# Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
#
# ghcr.io/brainwires/fleet-hub: fleet-hub, compiled, running as the image's non-root `deno` user
# (uid 1993) in /data, a volume. Build from the repository root:
#
#   docker build -f monitor/hub/Dockerfile -t fleet-hub .
#   docker run -d --name fleet-hub -p 8790:8790 -v fleet-hub:/data fleet-hub
#
# /data holds fleet-hub.json (optional; the hub's working directory, so `serve` finds it there) and,
# by default, fleet-hub-data/ (hub.db, audit.jsonl, admin-token). The binary is cross-compiled on
# the build platform, so a multi-arch build runs nothing under emulation.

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
    && sh monitor/compile.sh hub "$target" /out/fleet-hub \
    && mkdir -p /out/data

FROM ${DENO_IMAGE}
ARG VERSION=dev
LABEL org.opencontainers.image.title="fleet-hub" \
      org.opencontainers.image.description="The hub of Fleet Monitor" \
      org.opencontainers.image.source="https://github.com/Brainwires/fleet" \
      org.opencontainers.image.licenses="MIT OR Apache-2.0" \
      org.opencontainers.image.version="${VERSION}"
COPY --from=build /out/fleet-hub /usr/local/bin/fleet-hub
COPY --from=build --chown=1993:1993 /out/data /data
USER 1993:1993
WORKDIR /data
VOLUME /data
EXPOSE 8790
ENTRYPOINT ["/tini", "--", "fleet-hub"]
CMD ["serve"]
