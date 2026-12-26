import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { CommitCoordinator } from "#store/Commit.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { CaddyError } from "./DomainErrors.ts";
import type { Snapshot } from "./GatewaySnapshot.ts";
import type { GatewayStatusStore } from "./GatewayStatus.ts";

const FenceRow = Schema.Struct({
  kind: Schema.Literals(["address", "hostname"]),
  value: Schema.String,
  revision: Schema.Int,
});

export type FenceRow = typeof FenceRow.Type;

export const selectFences = ReadSql.use(
  (sql) => sql`SELECT kind, value, revision FROM gateway_fence ORDER BY kind, value`,
).pipe(Rows.all(FenceRow));

const escaped = (text: string) => Str.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&")(text);

/** Matches `value` as a complete IP address or hostname token in `config` (avoids prefix/suffix false positives). */
export const names = (config: string, value: string) =>
  new RegExp(`(?<![\\w.*-])${escaped(value)}(?![\\w-]|\\.\\w)`, "iu").test(config);

/** Returns fences at or below `revision` that no longer appear in Caddy's observed `running` config. */
export const lifted = (
  fences: ReadonlyArray<FenceRow>,
  revision: number,
  running: string | null,
): ReadonlyArray<FenceRow> =>
  Arr.filter(
    fences,
    (fence) => fence.revision <= revision && (running === null || !names(running, fence.value)),
  );

const countOf = (fences: ReadonlyArray<FenceRow>) => ({
  addresses: Arr.filter(fences, (fence) => fence.kind === "address").length,
  hostnames: Arr.filter(fences, (fence) => fence.kind === "hostname").length,
});

interface GatewayFencesDependencies {
  readonly gateways: GatewayStatusStore["gateways"];
  readonly lastRead: GatewayStatusStore["lastRead"];
  readonly state: GatewayStatusStore["state"];
}

export const makeGatewayFences = Effect.fnUntraced(function* ({
  gateways,
  lastRead,
  state,
}: GatewayFencesDependencies) {
  const commits = yield* CommitCoordinator;

  /**
   * Deletes fences matching the exact revision read, preserving any fence bumped by a newer drop,
   * and all of them once `gateway` restarted: what it ran says nothing of what runs now.
   */
  const unfence = (fences: ReadonlyArray<FenceRow>, gateway: number) =>
    commits
      .commit(
        WriteSql.use((sql) =>
          Effect.forEach(
            fences,
            (fence) => sql`
              DELETE FROM gateway_fence
              WHERE kind = ${fence.kind} AND value = ${fence.value} AND revision = ${fence.revision}
            `,
            { concurrency: 1, discard: true },
          ),
        ).pipe(
          Effect.andThen(Ref.get(gateways)),
          Effect.filterOrFail(
            (now) => now === gateway,
            () => CaddyError.make({ operation: "read", detail: "the gateway restarted since" }),
          ),
          Effect.as({ result: true }),
        ),
      )
      .pipe(
        Effect.catch((error) =>
          Effect.as(Effect.logWarning("gateway fences not lifted", error), false),
        ),
      );

  const liftFences = Effect.fn("CaddySync.liftFences")(function* (snapshot: Snapshot) {
    const gateway = yield* Ref.get(gateways);
    const read = yield* Ref.getAndSet(lastRead, Option.none());
    const lifting = Option.match(read, {
      onNone: (): ReadonlyArray<FenceRow> => [],
      onSome: (running) => lifted(snapshot.fences, snapshot.revision, running),
    });
    const done = lifting.length > 0 && (yield* unfence(lifting, gateway));
    const left = done
      ? Arr.filter(snapshot.fences, (fence) => !lifting.includes(fence))
      : snapshot.fences;
    yield* Ref.update(state, (current) => ({ ...current, fenced: countOf(left) }));
  });

  return { liftFences };
});
