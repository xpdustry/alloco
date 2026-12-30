import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, Query } from "effect/ui";

import {
  AccountOrgNodeClient,
  GetNodeHealth,
  GetNodeSettings,
  GetNodeStatus,
  GetSystem,
  GetSystemUpdate,
  ListSystemBackups,
} from "../access/accountOrgNodeApi.ts";
import { GetNodeIdentity } from "../api/sharedQueries.ts";
import { FollowedUpdate, furthest, isEnded, progressOf, UpdateProgress } from "./updateProgress.ts";

export class FollowSystemUpdate extends Query.Service<FollowSystemUpdate>()(
  "panel/FollowSystemUpdate",
  {
    args: FollowedUpdate.fields,
    success: UpdateProgress,
    staleTime: "2 seconds",
    refetchInterval: (result) =>
      AsyncResult.isSuccess(result) && isEnded(result.value) ? undefined : "2 seconds",
  },
) {
  static readonly layer = FollowSystemUpdate.toLayer(
    Effect.map(AccountOrgNodeClient, ({ health, system }) => {
      const seen = new Map<
        string,
        { readonly started: number; wentDown: boolean; progress: UpdateProgress | null }
      >();
      const answering = health.ready({}).pipe(
        Effect.map(({ version }) => version),
        Effect.catch((error) => Effect.succeed("version" in error ? error.version : null)),
      );
      const status = system.getSystemUpdate({}).pipe(Effect.orElseSucceed(() => null));
      return (followed) =>
        Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis;
          const known = seen.get(followed.updateId) ?? {
            started: at,
            wentDown: false,
            progress: null,
          };
          seen.set(followed.updateId, known);
          const version = yield* answering;
          known.wentDown ||= version === null;
          known.progress = furthest(
            known.progress,
            progressOf(followed, {
              answering: version,
              status: yield* status,
              waitedMs: at - known.started,
              wentDown: known.wentDown,
            }),
          );
          return known.progress;
        });
    }),
  );
}

export class RefreshAfterUpdate extends Command.Service<RefreshAfterUpdate>()(
  "panel/RefreshAfterUpdate",
  {
    success: Schema.Void,
    invalidates: () => [
      GetSystem,
      GetSystemUpdate,
      GetNodeSettings,
      GetNodeIdentity,
      GetNodeHealth,
      GetNodeStatus,
      ListSystemBackups,
    ],
  },
) {
  static readonly layer = RefreshAfterUpdate.toLayer(Effect.succeed(() => Effect.void));
}

export const FollowSystemUpdateLive = Layer.mergeAll(
  FollowSystemUpdate.layer.pipe(Layer.provide(AccountOrgNodeClient.layer)),
  RefreshAfterUpdate.layer,
);
