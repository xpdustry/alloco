import * as Context from "effect/Context";

/** The node's architecture as image platforms name it; tests provide another. */
export const NodeArchitecture = Context.Reference<string>("alloco/host/NodeArchitecture", {
  // oxlint-disable-next-line alloco/no-global-process-runtime -- the default reference itself; nothing else reads it, and it never changes within a process.
  defaultValue: () => (process.arch === "x64" ? "amd64" : process.arch),
});
