/** MCP tool handlers call `/v1` through the typed HTTP client and never invoke domain services directly. */
import type { MissingRights } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";

import * as Access from "#tools/AccessTools.ts";
import * as Backups from "#tools/BackupTools.ts";
import * as Builds from "#tools/BuildTools.ts";
import * as Places from "#tools/CatalogTools.ts";
import * as Config from "#tools/ConfigTools.ts";
import * as Files from "#tools/FileTools.ts";
import * as History from "#tools/HistoryTools.ts";
import * as Mods from "#tools/ModTools.ts";
import * as Operations from "#tools/OperationTools.ts";
import * as Runtime from "#tools/RuntimeTools.ts";
import * as System from "#tools/SystemTools.ts";
import { Caller, NodeOrigin, type V1 } from "#tools/ToolHelpers.ts";

import { tools } from "./McpToolkit.ts";

export type { V1 } from "#tools/ToolHelpers.ts";

const handlers = (api: V1, origin: Effect.Effect<string>) =>
  tools.toLayer({
    ...Places.handlers(api),
    ...Runtime.handlers(api),
    ...Files.handlers(api),
    ...Config.handlers(api),
    ...Operations.handlers(api),
    ...Backups.handlers(api),
    ...Mods.handlers(api),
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
