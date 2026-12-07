/**
 * Development default for the node version reported by the server, CLI, and `/v1/healthz`.
 * Release and CI Docker builds stamp the computed version here via `ALLOCO_VERSION`.
 */
export const VERSION = "0.0.0";

/** Single source of truth for the rootless BuildKit image pinned into release manifests and Docker labs. */
export const BUILDER_IMAGE = "moby/buildkit:v0.35.1-rootless";
