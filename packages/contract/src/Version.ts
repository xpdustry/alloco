/** Builds replace it through `scripts/Build.ts`'s `define`. */
declare const ALLOCO_VERSION: string | undefined;

/** The node version reported by the server, CLI, and `/api/live`; `0.0.0` when run from sources. */
export const VERSION = typeof ALLOCO_VERSION === "string" ? ALLOCO_VERSION : "0.0.0";

/** How Alloco, or a part of it, names itself in the requests it sends: `alloco-cli/2026.12.16`. */
export const userAgent = (part?: "cli" | "mcp" | "readiness") =>
  `alloco${part === undefined ? "" : `-${part}`}/${VERSION}`;

/** Single source of truth for the rootless BuildKit image pinned into release manifests and the labs. */
export const BUILDER_IMAGE = "moby/buildkit:v0.35.1-rootless";
