import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as SelfContainers from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

import * as InstallSettings from "#system/InstallSettings.ts";
import { HostCommand, NodeSelf } from "#system/NodeContainer.ts";
import * as UpdateRecord from "#system/UpdateRecord.ts";

export const layer = (options: {
  readonly dataDir: string;
  readonly socketPath: string;
  readonly nodeContainer: string | undefined;
}) =>
  Layer.effect(
    NodeSelf,
    Effect.gen(function* () {
      const containers = yield* SelfContainers.SelfContainers;
      const host = yield* Host;
      if (options.nodeContainer !== undefined) {
        yield* containers.boundLogs.pipe(
          Effect.catch((error) => Effect.logWarning("alloco's logs were not shortened", error)),
          Loops.repeat({ schedule: Schedule.spaced("1 minute") }),
          Background.forkScoped,
        );
      }
      return {
        container:
          options.nodeContainer === undefined
            ? Effect.succeedNone
            : Effect.mapError(containers.inspect(options.nodeContainer), ({ message }) => message),
        storageDir: containers.storageDir.pipe(Effect.option),
        lastUpdate: UpdateRecord.read(options.dataDir).pipe(
          Effect.mapError((error) => error.message),
          Effect.provideService(Host, host),
        ),
      };
    }),
  ).pipe(
    Layer.provide(SelfContainers.layer({ socketPath: options.socketPath })),
    Layer.merge(
      options.nodeContainer === undefined
        ? Layer.empty
        : Layer.succeed(HostCommand, InstallSettings.hostCommandOf(options.dataDir)),
    ),
  );
