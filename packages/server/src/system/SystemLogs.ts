/**
 * Node › Logs: alloco's own log (`@alloco/runtime/host/LogFile.ts`) a page at a time, newest first, for the node
 * admin alone. `LogScan.ts` reads the page.
 */
import { System } from "@alloco/contract";
import * as LogFile from "@alloco/runtime/host/LogFile.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import type { Forbidden } from "#access/AccessErrors.ts";
import type { ReadFailure } from "#access/Authorizer.ts";
import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import type { NotFound } from "#store/StoreErrors.ts";

import * as LogScan from "./LogScan.ts";

interface Shape {
  readonly read: (
    principal: Principal,
    query: LogScan.Query,
  ) => Effect.Effect<System.SystemLogsResponse, ReadFailure<Forbidden | NotFound>>;
}

export class SystemLogs extends Context.Service<SystemLogs, Shape>()("alloco/system/SystemLogs") {}

export interface Options {
  readonly dir?: string | undefined;
}

const make = Effect.fn("SystemLogs.make")(function* (options: Options) {
  const authorizer = yield* Authorizer;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = options.dir;

  const files =
    dir === undefined
      ? Effect.succeed<ReadonlyArray<string>>([])
      : LogFile.readFiles(dir).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.orDie,
        );

  const read: Shape["read"] = Effect.fn("SystemLogs.read")(function* (principal, query) {
    yield* authorizer.read(principal, (viewer) => viewer.require("system.read", {}));
    const texts = yield* files;
    return yield* LogScan.page(texts, query);
  });

  return SystemLogs.of({ read });
});

export const layer = (options: Options = {}) => Layer.effect(SystemLogs, make(options));
