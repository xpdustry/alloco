import { BUILDER_IMAGE } from "@alloco/contract";

import { type Probe } from "#builds/BuildKit.ts";

import { type Check } from "./HostChecks.ts";

export const builderCheck = (builder: Probe): Check => ({
  id: "builder",
  status: builder.usable ? "pass" : "degraded",
  title: "Rootless BuildKit",
  found: builder.detail,
  effect: builder.usable
    ? "Git builds can run in rootless BuildKit."
    : "Git builds are switched off.",
  fix: builder.usable
    ? null
    : `Set ALLOCO_BUILDER_IMAGE to a rootless BuildKit image (${BUILDER_IMAGE}), and let unprivileged processes create user namespaces on the host.`,
});
