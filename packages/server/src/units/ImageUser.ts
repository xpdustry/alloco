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
import type { WorkerFailed } from "@alloco/runtime/worker/WorkerErrors.ts";
import { parseUserSpec, type UserIds } from "@alloco/worker/PasswdUsers.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as BuildRows from "#builds/BuildRows.ts";
import { StepFailed, StepRefused } from "#ops/OperationErrors.ts";
import type * as StepDefinitions from "#ops/StepDefinitions.ts";

const IMAGE = "/img";

const EXPLICIT = "run the server as an explicit numeric uid and gid instead";

export interface AppUser {
  readonly uid: Ownership.ContainerUid;
  readonly gid: Ownership.ContainerGid;
}

/** Maps root to `DEFAULT_APP_USER`, rejects out-of-range IDs, and replaces GID 0 with the default app group. */
const ownUser = (raw: string, ids: UserIds): Effect.Effect<AppUser, StepRefused> => {
  if (ids.uid === 0) return Effect.succeed(Ownership.DEFAULT_APP_USER);
  const gid = ids.gid === 0 ? Ownership.DEFAULT_APP_USER.gid : ids.gid;
  if (!Ownership.isContainerUid(ids.uid) || !Ownership.isContainerGid(gid)) {
    return Effect.fail(
      StepRefused.make({ reason: `the image's user ${raw} is out of the id range: ${EXPLICIT}` }),
    );
  }
  return Effect.succeed({ uid: ids.uid, gid });
};

const refusal = (raw: string, failure: WorkerFailed) => {
  const said = Option.getOrUndefined(AllocoWorker.resultOf(failure.logs));
  return said?.status === "refused"
    ? StepRefused.make({ reason: said.detail ?? `the image's user ${raw} is not known` })
    : failure;
};

export const resolveImageUser = Effect.fn("ImageUser.resolveImageUser")(function* (
  context: StepDefinitions.StepContext,
  engine: Engine["Service"],
  image: string,
  workerImage: string,
  auth: RegistryAuth | undefined,
) {
  const found = yield* engine.inspectImage(image).pipe(
    Effect.catchTags({
      EngineNotFound: () =>
        BuildRows.isBuiltDigest(image)
          ? Effect.fail(StepRefused.make({ reason: BuildRows.goneDetail(image) }))
          : engine.pullImage(image, auth),
    }),
  );
  const spec = parseUserSpec(found.user);
  if (spec.kind === "root") return Ownership.DEFAULT_APP_USER;
  if (spec.kind === "ids") return yield* ownUser(found.user, spec);
  const ran = yield* context
    .runWorker({
      kind: "resolve-user",
      image: workerImage,
      entrypoint: AllocoWorker.WORKER_ENTRYPOINT,
      command: AllocoWorker.commandOf("resolve-user", { image: IMAGE, user: found.user }),
      mounts: [{ type: "image", source: image, target: IMAGE }],
    })
    .pipe(Effect.catchTags({ WorkerFailed: (failed) => Effect.fail(refusal(found.user, failed)) }));
  const said = Option.getOrUndefined(AllocoWorker.resultOf(ran.logs));
  if (said?.status === "refused") {
    return yield* StepRefused.make({
      reason: said.detail ?? `the image's user ${found.user} is not known`,
    });
  }
  if (said?.status !== "ok" || said.user === undefined) {
    return yield* StepFailed.make({
      reason: "the resolve-user worker ended without naming a user",
    });
  }
  return yield* ownUser(found.user, said.user);
});
