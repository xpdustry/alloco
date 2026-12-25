/** Vitest global setup of the labs, and the images they run. */
import { BUILDER_IMAGE, VERSION } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Schema from "effect/Schema";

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
  node: "oven/bun:1.5.0-slim",
  builder: BUILDER_IMAGE,
} as const;

export const ALPINE = "alpine:3.21";

/** The registry labs publish their own images to, as alloco runs servers from a registry only. */
export const REGISTRY_IMAGE = "registry:3";

export const TOOLS_DOCKERFILE = `FROM ${ALPINE}
RUN apk add --no-cache acl coreutils findutils git tar
`;

export const PROBE_DOCKERFILE = `FROM ${ALPINE}
RUN apk add --no-cache python3
`;

/** Content-addressed tag so labs skip rebuilding when the Dockerfile matches. */
export const labImageTag = (name: string, dockerfile: string) =>
  `${name}:${Crypto.sha256Hex(dockerfile).slice(0, 16)}`;

export type CheckoutImage = (typeof CHECKOUT_IMAGES)[keyof typeof CHECKOUT_IMAGES];

class BuildFailed extends Schema.TaggedError<BuildFailed>()("BuildFailed", {
  image: Schema.String,
  code: Schema.Int,
}) {
  override get message() {
    return `buildctl exited ${this.code} for ${this.image}. Is buildkitd running?`;
  }
}

export const checkoutRoot = Effect.gen(function* () {
  const path = yield* Path.Path;
  return path.resolve(import.meta.dirname, "../../../..");
});

interface Build {
  readonly image: string;
  readonly context: string;
  readonly dockerfiles: string;
  readonly filename: string;
  readonly args?: ReadonlyArray<string>;
}

/** `buildctl` arguments for the host's buildkitd, whose worker keeps the image in containerd. */
export const buildctlArgs = ({ image, context, dockerfiles, filename, args = [] }: Build) => [
  "build",
  "--progress=plain",
  "--frontend=dockerfile.v0",
  `--local=context=${context}`,
  `--local=dockerfile=${dockerfiles}`,
  `--opt=filename=${filename}`,
  ...args.map((arg) => `--opt=build-arg:${arg}`),
  `--output=type=image,name=docker.io/${image},unpack=true,compression=uncompressed`,
];

export const buildCheckoutImage = Effect.fn("CheckoutImages.buildCheckoutImage")(function* (
  image: CheckoutImage,
  { tag, version }: { readonly tag: string; readonly version: string } = {
    tag: image.tag,
    version: VERSION,
  },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const checkout = yield* checkoutRoot;
  const code = yield* spawner.exitCode(
    ChildProcess.make(
      "buildctl",
      buildctlArgs({
        image: tag,
        context: checkout,
        dockerfiles: `${checkout}/docker`,
        filename: image.dockerfile,
        args: [`ALLOCO_VERSION=${version}`],
      }),
      { extendEnv: true, stdout: "ignore", stderr: "inherit" },
    ),
  );
  if (code !== 0) return yield* BuildFailed.make({ image: tag, code });
});

const built = Effect.fn("CheckoutImages.built")(function* () {
  const image = CHECKOUT_IMAGES.worker;
  const given = yield* Config.option(Config.NonEmptyString(image.variable));
  if (given._tag === "Some") return;
  yield* buildCheckoutImage(image);
  // Vitest forks its workers after global setup, with the environment as it is then.
  process.env[image.variable] = image.tag;
});

export const setup = () => Effect.runPromise(built().pipe(Effect.provide(BunServices.layer)));
