/** Single source of truth for the node version reported by the server, CLI, `/v1/healthz`, and release images. */
export const VERSION = "0.0.0";

/** Single source of truth for the rootless BuildKit image pinned into release manifests and Docker labs. */
export const BUILDER_IMAGE = "moby/buildkit:v0.26.3-rootless";
