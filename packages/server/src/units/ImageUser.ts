/**
 * Resolves the container user for an app whose spec omits `user` by inspecting the pinned image's
 * `USER` (using a contained worker to read `/etc/passwd` and `/etc/group` for named users).
 *
 * Units never run as root or GID 0: unset/root falls back to `DEFAULT_APP_USER`, and a non-root
 * user with primary GID 0 keeps its UID while moving to the default app group.
 */
import { Ownership } from "@alloco/contract";
import type { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { RegistryAuth } from "@alloco/runtime/engine/EngineTypes.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import { parseUserSpec, type UserIds } from "@alloco/worker/PasswdUsers.ts";
import * as Effect from "effect/Effect";

import * as BuildRows from "#builds/BuildRows.ts";
import { StepFailed, StepRefused } from "#ops/OperationErrors.ts";
import type * as StepDefinitions from "#ops/StepDefinitions.ts";

const IMAGE = "/img";

/** Root becomes the default app user, and group 0 the default app group. */
const ownUser = (raw: string, { uid, gid }: UserIds) => {
  if (uid === 0) return Effect.succeed(Ownership.DEFAULT_APP_USER);
  const own = gid === 0 ? Ownership.DEFAULT_APP_USER.gid : gid;
  return Ownership.isContainerUid(uid) && Ownership.isContainerGid(own)
    ? Effect.succeed({ uid, gid: own })
    : Effect.fail(
        StepRefused.make({
          reason: `the image's user ${raw} is out of the id range: run the server as an explicit numeric uid and gid instead`,
        }),
      );
};

/** What the worker said, whether it failed or not. */
const saidIn = Effect.fnUntraced(function* (raw: string, logs: string) {
  const said = AllocoWorker.resultOf(logs);
  if (said?.status !== "refused") return said;
  const reason = said.detail ?? `the image's user ${raw} is not known`;
  return yield* StepRefused.make({ reason });
});

export const resolveImageUser = Effect.fn("ImageUser.resolveImageUser")(function* (
  context: StepDefinitions.StepContext,
  engine: Engine["Service"],
  image: string,
  workerImage: string,
  auth: RegistryAuth | undefined,
) {
  const { user } = yield* engine.inspectImage(image).pipe(
    Effect.catchTags({
      EngineNotFound: () =>
        BuildRows.isBuiltDigest(image)
          ? Effect.fail(StepRefused.make({ reason: BuildRows.goneDetail(image) }))
          : engine.pullImage(image, auth),
    }),
  );
  const spec = parseUserSpec(user);
  if (spec.kind === "root") return Ownership.DEFAULT_APP_USER;
  if (spec.kind === "ids") return yield* ownUser(user, spec);
  const ran = yield* context
    .runWorker({
      kind: "resolve-user",
      image: workerImage,
      ...AllocoWorker.job("resolve-user", { image: IMAGE, user }),
      mounts: [{ type: "image", source: image, target: IMAGE }],
    })
    .pipe(
      Effect.catchTags({
        WorkerFailed: (failed) => Effect.andThen(saidIn(user, failed.logs), Effect.fail(failed)),
      }),
    );
  const said = yield* saidIn(user, ran.logs);
  if (said?.status !== "ok" || said.user === undefined) {
    const reason = "the resolve-user worker ended without naming a user";
    return yield* StepFailed.make({ reason });
  }
  return yield* ownUser(user, said.user);
});
