import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as SelfContainers from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";

import * as InstallSettings from "#system/InstallSettings.ts";
import { HostCommand, NodeSelf } from "#system/NodeContainer.ts";
import * as UpdateRecord from "#system/UpdateRecord.ts";

export const layer = (options: {
  readonly dataDir: string;
  readonly socketPath: string;
  readonly nodeContainer: Option.Option<string>;
}) =>
  Layer.effect(
    NodeSelf,
    Effect.gen(function* () {
      const containers = yield* SelfContainers.SelfContainers;
      const host = yield* Host;
      if (Option.isSome(options.nodeContainer)) {
        yield* containers.boundLogs.pipe(
          Effect.catch((error) => Effect.logWarning("alloco's logs were not shortened", error)),
          Loops.repeat({ schedule: Schedule.spaced("1 minute") }),
          Background.forkScoped,
        );
      }
      return {
        container: Option.match(options.nodeContainer, {
          onNone: () => Effect.succeedNone,
          onSome: (name) =>
            containers.inspect(name).pipe(
              Effect.mapBoth({
                onSuccess: Option.map((found) => ({
                  id: found.id,
                  name: found.name,
                  restartPolicy: found.restartPolicy,
                  watched: found.watched,
                })),
                onFailure: (error) => error.message,
              }),
            ),
        }),
        storageDir: containers.storageDir.pipe(Effect.option),
        lastUpdate: UpdateRecord.read(options.dataDir).pipe(
          Effect.mapBoth({
            onSuccess: Option.map((record) => ({
              kind: record.kind ?? "update",
              stage: record.stage,
              version: record.to.version,
              failure: record.failure,
              at: record.updatedAt,
            })),
            onFailure: (error) => error.message,
          }),
          Effect.provideService(Host, host),
        ),
      };
    }),
  ).pipe(
    Layer.provide(SelfContainers.layer({ socketPath: options.socketPath })),
    Layer.merge(
      Option.isNone(options.nodeContainer)
        ? Layer.empty
        : Layer.succeed(HostCommand, InstallSettings.hostCommandOf(options.dataDir)),
    ),
  );
