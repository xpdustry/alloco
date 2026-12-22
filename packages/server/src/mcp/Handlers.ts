/** MCP tool handlers call `/v1` through the typed HTTP client and never invoke domain services directly. */
import type { MissingRights } from "@alloco/contract/pure";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";

import { tools } from "./Tools.ts";
import * as Access from "./tools/Access.ts";
import * as Backups from "./tools/Backups.ts";
import * as Builds from "./tools/Builds.ts";
import * as Config from "./tools/Config.ts";
import * as Files from "./tools/Files.ts";
import * as History from "./tools/History.ts";
import * as Operations from "./tools/Operations.ts";
import * as Places from "./tools/Places.ts";
import * as Runtime from "./tools/Runtime.ts";
import { Caller, NodeOrigin, type V1 } from "./tools/Shared.ts";
import * as System from "./tools/System.ts";

export type { V1 } from "./tools/Shared.ts";

const handlers = (api: V1, origin: Effect.Effect<string>) =>
  tools.toLayer({
    ...Places.handlers(api),
    ...Runtime.handlers(api),
    ...Files.handlers(api),
    ...Config.handlers(api),
    ...Operations.handlers(api),
    ...Backups.handlers(api),
    ...Builds.handlers(api),
    ...History.handlers(api),
    ...Access.handlers(api, origin),
    ...System.handlers(api),
  });

/** The tools over `api`, a client of the node at `origin`, or the one each request reached. */
export const layer = (
  api: V1,
  origin: string | Effect.Effect<string>,
  caller: MissingRights.Caller = "token",
) => {
  const reached = Predicate.isString(origin) ? Effect.succeed(origin) : origin;
  return Layer.provide(
    handlers(api, reached),
    Layer.mergeAll(Layer.succeed(NodeOrigin)(reached), Layer.succeed(Caller)(caller)),
  );
};
