import type { Builds } from "@alloco/contract";

export const isActiveBuild = (state: Builds.BuildState) =>
  state === "running" || state === "needs_attention";

export const isDeployableBuild = (build: Pick<Builds.Build, "state" | "imageAvailable">) =>
  build.state === "succeeded" && build.imageAvailable;
