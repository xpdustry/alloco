/** MCP tool handlers call `/v1` through the typed HTTP client and never invoke domain services directly. */
import type { MissingRights } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";

import { Caller, NodeOrigin, type V1 } from "#tools/ToolHelpers.ts";

import { registryHandlers, tools } from "./McpToolkit.ts";

export type { V1 } from "#tools/ToolHelpers.ts";

const handlers = (api: V1, origin: Effect.Effect<string>) =>
  tools.toLayer(registryHandlers(api, origin));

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
