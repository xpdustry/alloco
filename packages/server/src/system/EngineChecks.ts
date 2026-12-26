import { BUILDER_IMAGE } from "@alloco/contract";

import { type Probe } from "#builds/BuildKit.ts";

import { type Check } from "./HostChecks.ts";

export const builderCheck = (builder: Probe): Check => ({
  id: "builder",
  status: builder.usable ? "pass" : "degraded",
  title: builder.usable ? "Git builds" : "Git builds are off",
  found: builder.detail,
  effect: builder.usable
    ? "Git builds can run in rootless BuildKit."
    : "Servers that run an image are not affected.",
  fix: builder.usable
    ? null
    : [
        {
          text: `Set ALLOCO_BUILDER_IMAGE to a rootless BuildKit image (${BUILDER_IMAGE}), and let unprivileged processes create user namespaces on the host.`,
        },
      ],
});
