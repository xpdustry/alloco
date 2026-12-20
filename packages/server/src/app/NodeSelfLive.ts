import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { SelfContainers } from "#engine/SelfContainers.ts";
import * as SelfContainersLayer from "#engine/SelfContainers.ts";
import { Host } from "#host/Host.ts";
import { NodeSelf } from "#lifecycle/NodeContainer.ts";
import * as UpdateRecord from "#system/UpdateRecord.ts";

export const layer = (options: {
  readonly dataDir: string;
  readonly socketPath: string;
  readonly nodeContainer: Option.Option<string>;
}) =>
  Layer.effect(
    NodeSelf,
    Effect.gen(function* () {
      const containers = yield* SelfContainers;
      const host = yield* Host;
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
                })),
                onFailure: (error) => error.message,
              }),
            ),
        }),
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
  ).pipe(Layer.provide(SelfContainersLayer.layer({ socketPath: options.socketPath })));
