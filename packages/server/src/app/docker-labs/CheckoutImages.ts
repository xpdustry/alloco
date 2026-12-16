/**
 * Vitest global setup for `test:docker` and `test:recipes`, plus shared image definitions used by
 * `Dind.ts`, `Lab.ts`, and `Installed.ts`. Builds `alloco` from this checkout unless
 * `ALLOCO_LAB_WORKER_IMAGE` is set.
 */
import { BUILDER_IMAGE, VERSION } from "@alloco/contract";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Schema from "effect/Schema";

import * as Crypto from "#crypto/Crypto.ts";

export const CHECKOUT_IMAGES = {
  worker: {
    dockerfile: "alloco.Dockerfile",
    variable: "ALLOCO_LAB_WORKER_IMAGE",
    tag: "alloco-lab/alloco:checkout",
  },
  gateway: {
    dockerfile: "gateway.Dockerfile",
    variable: "ALLOCO_LAB_GATEWAY_IMAGE",
    tag: "alloco-lab/alloco-gateway:checkout",
  },
} as const;

export const LAB_DEFAULTS = {
  caddy: "caddy:2-alpine",
  node: "node:26-slim",
  builder: BUILDER_IMAGE,
} as const;

export const ALPINE = "alpine:3.21";

/** The registry labs publish their own images to, as alloco runs servers from a registry only. */
export const REGISTRY_IMAGE = "registry:3";

/** Upstream images pre-pulled by `Dind.ts` for shared use across labs. */
export const UPSTREAM_IMAGES = [
  ALPINE,
  REGISTRY_IMAGE,
  LAB_DEFAULTS.caddy,
  LAB_DEFAULTS.node,
  LAB_DEFAULTS.builder,
];

export const TOOLS_DOCKERFILE = `FROM ${ALPINE}
RUN apk add --no-cache acl coreutils findutils git tar
`;

export const PROBE_DOCKERFILE = `FROM ${ALPINE}
RUN apk add --no-cache python3
`;

export const LAB_IMAGES = [
  { name: "alloco-lab/tools", dockerfile: TOOLS_DOCKERFILE },
  { name: "alloco-lab/probe", dockerfile: PROBE_DOCKERFILE },
] as const;

/** Content-addressed tag so labs skip rebuilding when the Dockerfile matches. */
export const labImageTag = (name: string, dockerfile: string) =>
  `${name}:${Crypto.sha256Hex(dockerfile).slice(0, 16)}`;

export type CheckoutImage = (typeof CHECKOUT_IMAGES)[keyof typeof CHECKOUT_IMAGES];

class BuildFailed extends Schema.TaggedError<BuildFailed>()("BuildFailed", {
  dockerfile: Schema.String,
  code: Schema.Int,
}) {
  override get message() {
    return `docker build -f ${this.dockerfile} exited ${this.code}`;
  }
}

export const checkoutRoot = Effect.gen(function* () {
  const path = yield* Path.Path;
  return path.resolve(import.meta.dirname, "../../../../..");
});

export const buildCheckoutImage = Effect.fn("CheckoutImages.buildCheckoutImage")(function* (
  image: CheckoutImage,
  checkout: string,
  dockerHost?: string,
) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const dockerfile = path.join(checkout, "docker", image.dockerfile);
  const code = yield* spawner.exitCode(
    ChildProcess.make(
      "docker",
      [
        "build",
        "--quiet",
        // Suppress provenance and timestamps so identical inputs keep the same image ID across
        // builds and warm engines skip reloading.
        "--provenance=false",
        "--build-arg",
        "SOURCE_DATE_EPOCH=0",
        "--file",
        dockerfile,
        "--build-arg",
        `ALLOCO_VERSION=${VERSION}`,
        "--tag",
        image.tag,
        checkout,
      ],
      {
        env: dockerHost === undefined ? {} : { DOCKER_HOST: dockerHost },
        extendEnv: true,
        stdout: "ignore",
        stderr: "inherit",
      },
    ),
  );
  if (code !== 0) return yield* BuildFailed.make({ dockerfile, code });
});

const built = Effect.fn("CheckoutImages.built")(function* () {
  const image = CHECKOUT_IMAGES.worker;
  const given = yield* Config.option(Config.NonEmptyString(image.variable));
  if (given._tag === "Some") return;
  const socket = yield* Config.String("DOCKER_SOCKET").pipe(
    Config.withDefault("/var/run/docker.sock"),
  );
  const checkout = yield* checkoutRoot;
  yield* buildCheckoutImage(image, checkout, `unix://${socket}`);
  // Vitest forks its workers after global setup, with the environment as it is then.
  // oxlint-disable-next-line effecttsgo/process-env-in-effect -- handing the tag to the forked workers.
  process.env[image.variable] = image.tag;
});

export const setup = () => Effect.runPromise(built().pipe(Effect.provide(NodeServices.layer)));
