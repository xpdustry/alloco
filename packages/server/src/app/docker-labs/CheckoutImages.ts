/**
 * `pnpm test:docker`'s global setup: this checkout's `alloco` image, built once by the labs'
 * engine from `docker/alloco.Dockerfile`, so a run on a fresh engine needs no variable set.
 * `ALLOCO_LAB_WORKER_IMAGE` names an existing image instead; the gateway image is built lazily by
 * `Installed.ts`, the only lab that uses it.
 */
import { VERSION } from "@alloco/contract";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Schema from "effect/Schema";

const WORKER_IMAGE = {
  name: "alloco",
  variable: "ALLOCO_LAB_WORKER_IMAGE",
  tag: "alloco-lab/alloco:checkout",
} as const;

class BuildFailed extends Schema.TaggedError<BuildFailed>()("BuildFailed", {
  dockerfile: Schema.String,
  code: Schema.Int,
}) {
  override get message() {
    return `docker build -f ${this.dockerfile} exited ${this.code}`;
  }
}

const built = Effect.fn("CheckoutImages.built")(function* () {
  const given = yield* Config.option(Config.NonEmptyString(WORKER_IMAGE.variable));
  if (given._tag === "Some") return;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const socket = yield* Config.String("DOCKER_SOCKET").pipe(
    Config.withDefault("/var/run/docker.sock"),
  );
  const checkout = path.resolve(import.meta.dirname, "../../../../..");
  const dockerfile = path.join(checkout, "docker", `${WORKER_IMAGE.name}.Dockerfile`);
  const code = yield* spawner.exitCode(
    ChildProcess.make(
      "docker",
      [
        "build",
        "--quiet",
        "--file",
        dockerfile,
        "--build-arg",
        `ALLOCO_VERSION=${VERSION}`,
        "--tag",
        WORKER_IMAGE.tag,
        checkout,
      ],
      {
        env: { DOCKER_HOST: `unix://${socket}` },
        extendEnv: true,
        stdout: "ignore",
        stderr: "inherit",
      },
    ),
  );
  if (code !== 0) return yield* BuildFailed.make({ dockerfile, code });
  // Vitest forks its workers after global setup, with the environment as it is then.
  // oxlint-disable-next-line effecttsgo/process-env-in-effect -- handing the tag to the forked workers.
  process.env[WORKER_IMAGE.variable] = WORKER_IMAGE.tag;
});

export const setup = () => Effect.runPromise(built().pipe(Effect.provide(NodeServices.layer)));
