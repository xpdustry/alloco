import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as ImageReference from "@alloco/core/images/ImageReference.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Pull from "effect/Pull";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import { EngineConflict, EngineError, EngineNotFound, failedAs } from "../EngineErrors.ts";
import type { EngineShape, ImageInspect, RegistryAuth } from "../EngineTypes.ts";
import * as Api from "./ContainerdMessages.ts";
import type { Connection, LeaseId } from "./Grpc.ts";
import { withLease } from "./Leases.ts";
import * as Oci from "./Oci.ts";
import type { Any } from "./Protobuf.ts";
import { hostOf, parseReference } from "./Registry.ts";
import { SNAPSHOTTER } from "./Snapshots.ts";

const TRANSFER_TIMEOUT = "1 hour";
const OPEN_TIMEOUT = "30 seconds";
const MAX_DATA_BYTES = 32 * 1024;
const AUTH_CREDENTIALS = 1;
/** Where operators configure registry mirrors. containerd 2.4 ignores `config_path` for transfers. */
const HOSTS_DIR = "/etc/containerd/certs.d";

/** The snapshot key containerd unpacks layers to (OCI image spec, "Layer ChainID"). */
export const chainIdOf = (diffIds: ReadonlyArray<string>) =>
  Arr.reduce(diffIds, "", (parent, diff) =>
    parent === "" ? diff : `sha256:${Crypto.sha256Hex(`${parent} ${diff}`)}`,
  );

const fullName = ({ domain, path, tag, digest }: ImageReference.ImageReference) => {
  const version = tag ?? (digest === undefined ? "latest" : undefined);
  const tagged = version === undefined ? "" : `:${version}`;
  return `${domain}/${path}${tagged}${digest === undefined ? "" : `@${digest}`}`;
};

const digestOf = (image: Api.Image) => image.target?.digest ?? "";

const referencesOf = (images: ReadonlyArray<Api.Image>) =>
  Arr.flatMap(images, (image) =>
    Result.match(ImageReference.parse(image.name), {
      onFailure: () => [],
      onSuccess: (reference) => [{ image, reference }],
    }),
  );

const tagsOf = (images: ReadonlyArray<Api.Image>) =>
  Arr.map(
    Arr.filter(referencesOf(images), ({ reference }) => reference.tag !== undefined),
    ({ reference }) => ImageReference.familiar({ ...reference, digest: undefined }),
  );

const repoDigestsOf = (images: ReadonlyArray<Api.Image>) =>
  Arr.dedupe(
    Arr.map(referencesOf(images), ({ image, reference }) =>
      ImageReference.pinnedTo(reference, digestOf(image)),
    ),
  );

export const make = (dependencies: {
  readonly connection: Connection;
  readonly architecture: string;
  readonly resolveImage: EngineShape["resolveImage"];
}) => {
  const { connection, architecture, resolveImage } = dependencies;
  const platform = { os: "linux", architecture };
  const unpacks = [{ platform, snapshotter: SNAPSHOTTER }];

  const list = (operation: string, ...filters: ReadonlyArray<string>) =>
    Effect.map(
      connection.call(Api.Images.List, { filters }, { operation }),
      ({ images }) => images,
    );
  const withDigest = (operation: string, digest: string) =>
    list(operation, `target.digest==${digest}`);

  /** Every name of the image `ref` stands for: a tag, a digest in its repository, or an ID. */
  const named = Effect.fnUntraced(function* (operation: string, ref: string) {
    const find = Effect.fnUntraced(function* () {
      if (Oci.isDigest(ref)) return yield* withDigest(operation, ref);
      const reference = yield* parseReference(operation, ref);
      const stored = yield* list(operation, `name==${fullName(reference)}`);
      if (stored.length > 0 || reference.digest === undefined) return stored;
      const holders = yield* withDigest(operation, reference.digest);
      return Arr.map(
        Arr.filter(
          referencesOf(holders),
          ({ reference: { domain, path } }) =>
            domain === reference.domain && path === reference.path,
        ),
        ({ image }) => image,
      );
    });
    const images = yield* find();
    if (Arr.isReadonlyArrayNonEmpty(images)) return images;
    return yield* EngineNotFound.make({ operation, kind: "image", id: ref });
  });

  const read = Effect.fnUntraced(function* <A>(
    operation: string,
    digest: string,
    decode: (text: string) => Effect.Effect<A, { readonly message: string }>,
  ) {
    const target = { kind: "image", id: digest } as const;
    const request = { digest, size: Oci.MAX_DOCUMENT_BYTES };
    const chunks = yield* connection.stream(Api.ReadContent, request, { operation, target }).pipe(
      Stream.map(({ data }) => data),
      Stream.decodeText,
      Stream.runCollect,
    );
    return yield* Effect.mapError(decode(Arr.join(chunks, "")), ({ message }) =>
      EngineError.make({ operation, detail: `${digest} is unreadable: ${message}` }),
    );
  });

  const manifestOf = Effect.fnUntraced(function* (operation: string, image: Api.Image) {
    const top = yield* read(operation, digestOf(image), Oci.decodeDocument);
    if (top.manifests === undefined) return top;
    const own = top.manifests.find(
      (each) => each.platform?.os === "linux" && each.platform.architecture === architecture,
    );
    if (own !== undefined) return yield* read(operation, own.digest, Oci.decodeDocument);
    const detail = `${image.name} has no image for linux/${architecture}`;
    return yield* EngineError.make({ operation, detail });
  });

  /** What a container of the image is made from. */
  const resolve = Effect.fnUntraced(function* (operation: string, ref: string) {
    const [image] = yield* named(operation, ref);
    const { name } = image;
    const { config: descriptor } = yield* manifestOf(operation, image);
    if (descriptor === undefined) {
      return yield* EngineError.make({ operation, detail: `${name} has no config` });
    }
    const { config, rootfs } = yield* read(operation, descriptor.digest, Oci.decodeConfig);
    const digest = digestOf(image);
    return { name, digest, config: config ?? {}, chainId: chainIdOf(rootfs.diff_ids) };
  });

  const inspectImage: EngineShape["inspectImage"] = Effect.fn("Engine.inspectImage")(
    function* (ref) {
      const operation = "inspect image";
      const { digest, config } = yield* resolve(operation, ref);
      const names = yield* withDigest(operation, digest);
      return {
        id: digest,
        repoDigests: repoDigestsOf(names),
        volumes: Object.keys(config.Volumes ?? {}),
        user: config.User ?? "",
        entrypoint: config.Entrypoint ?? [],
        cmd: config.Cmd ?? [],
      } satisfies ImageInspect;
    },
  );

  /** Opens a stream that a `Transfer` can name. */
  const openStream = Effect.fnUntraced(function* (operation: string, prefix: string) {
    const id = `${prefix}-${Crypto.randomHex(16)}`;
    const stream = yield* connection.duplex(Api.Stream, { operation });
    yield* stream.send(Api.StreamInit.pack({ id }));
    const next = Queue.take(stream.received).pipe(
      Effect.catchTags({
        Done: () => EngineError.make({ operation, detail: "containerd ended the stream" }),
      }),
    );
    // containerd acknowledges the stream once `Transfer` can name it.
    const detail = `containerd did not open a stream within ${OPEN_TIMEOUT}`;
    yield* Effect.timeoutOrElse(next, {
      duration: OPEN_TIMEOUT,
      orElse: () => EngineError.make({ operation, detail }),
    });
    return { ...stream, id, next };
  });

  /** Moves an image into containerd while `beside` talks to it over a stream. */
  const transfer = <E = never>(
    operation: string,
    lease: LeaseId,
    message: { readonly source: Any; readonly destination: Any },
    beside?: Effect.Effect<void, E>,
  ) => {
    const moved = connection.call(Api.Transfer, message, {
      operation,
      lease,
      timeout: TRANSFER_TIMEOUT,
    });
    return Effect.asVoid(
      beside === undefined ? moved : Effect.raceFirst(moved, Effect.andThen(beside, Effect.never)),
    );
  };

  /** Answers containerd's requests for credentials with `auth`, for the reference's registry alone. */
  const credentials = Effect.fnUntraced(function* (
    operation: string,
    reference: ImageReference.ImageReference,
    auth: RegistryAuth,
  ) {
    const stream = yield* openStream(operation, "auth");
    const own = new Set([reference.domain, hostOf(reference)]);
    const answer = Effect.fnUntraced(function* (request: Any) {
      const { host } = yield* Effect.fromResult(
        Result.mapError(Api.AuthRequest.decode(request.value), failedAs(operation)),
      );
      const secret = Redacted.value(auth.password);
      const known = { authType: AUTH_CREDENTIALS, username: auth.username, secret };
      yield* stream.send(Api.AuthResponse.pack(own.has(host) ? known : {}));
    });
    return { id: stream.id, answers: Loops.each(Stream.fromQueue(stream.received), answer) };
  });

  const pullImage: EngineShape["pullImage"] = Effect.fn("Engine.pullImage")(function* (ref, auth) {
    const operation = "pull image";
    const reference = yield* parseReference(operation, ref);
    const name = fullName(reference);
    // containerd sends the password to whichever token service the registry names.
    if (auth !== undefined) yield* resolveImage(ref, auth);
    const destination = Api.ImageStore.pack({ name, platforms: [platform], unpacks });
    const sourceOf = (auth_stream?: string) =>
      Api.OCIRegistry.pack({ reference: name, resolver: { host_dir: HOSTS_DIR, auth_stream } });
    yield* withLease(connection, operation, (lease) =>
      Effect.gen(function* () {
        if (auth === undefined) {
          return yield* transfer(operation, lease, { source: sourceOf(), destination });
        }
        const { id, answers } = yield* credentials(operation, reference, auth);
        yield* transfer(operation, lease, { source: sourceOf(id), destination }, answers);
      }).pipe(Effect.scoped),
    );
    return yield* inspectImage(name);
  });

  /**
   * Sends `archive` no faster than containerd takes it (`core/transfer/streaming/stream.go`): it
   * grants a window of bytes, and grants more as it reads.
   */
  const feed = Effect.fnUntraced(function* <E>(
    operation: string,
    archive: Stream.Stream<Uint8Array, E>,
  ) {
    const stream = yield* openStream(operation, "import");
    let window = 0;
    const send = Effect.fnUntraced(function* (chunk: Uint8Array) {
      for (let at = 0; at < chunk.length;) {
        while (window <= 0) {
          const { value } = yield* stream.next;
          const granted = Result.mapError(Api.WindowUpdate.decode(value), failedAs(operation));
          window += (yield* Effect.fromResult(granted)).update;
        }
        const data = chunk.subarray(at, at + Math.min(window, MAX_DATA_BYTES));
        yield* stream.send(Api.Data.pack({ data }));
        window -= data.length;
        at += data.length;
      }
    });
    return { id: stream.id, sent: Effect.andThen(Loops.each(archive, send), stream.end) };
  });

  const loadImage: EngineShape["loadImage"] = Effect.fn("Engine.loadImage")(function* <E>(
    ref: string,
    archive: Stream.Stream<Uint8Array, E>,
  ) {
    const operation = "load image";
    const name = yield* Effect.map(parseReference(operation, ref), fullName);
    const destination = Api.ImageStore.pack({
      platforms: [platform],
      extra_references: [{ name, is_prefix: true }],
      unpacks,
    });
    // An archive may start long after the load does, and the lease and the transfer both expire.
    const pull = yield* Stream.toPull(archive);
    const first = yield* Pull.catchDone(pull, () =>
      EngineError.make({ operation, detail: `The archive for ${ref} is empty.` }),
    );
    const flowing = Stream.concat(Stream.fromArray(first), Stream.fromPull(Effect.succeed(pull)));
    yield* withLease(connection, operation, (lease) =>
      Effect.scoped(
        Effect.flatMap(feed(operation, flowing), ({ id, sent }) => {
          const source = Api.ImageImportStream.pack({ stream: id });
          return transfer(operation, lease, { source, destination }, sent);
        }),
      ),
    );
    return yield* inspectImage(name).pipe(
      Effect.catchTags({
        EngineNotFound: () =>
          EngineError.make({ operation, detail: `The archive has no image named ${ref}.` }),
      }),
    );
  }, Effect.scoped);

  const listImages: EngineShape["listImages"] = Effect.gen(function* () {
    const operation = "list images";
    const byDigest = yield* Effect.map(list(operation), Arr.groupBy(digestOf));
    return yield* Effect.forEach(
      Object.entries(byDigest),
      Effect.fnUntraced(function* ([id, images]) {
        const { layers = [] } = yield* manifestOf(operation, images[0]).pipe(
          // Removed since it was listed, or stored without this platform's content.
          Effect.catchTags({ EngineNotFound: () => Effect.succeed({ layers: [] }) }),
        );
        return {
          id,
          repoTags: tagsOf(images),
          repoDigests: repoDigestsOf(images),
          layers: Arr.map(layers, ({ digest, size }) => [digest, size] as const),
          sizeBytes: Arr.reduce(layers, 0, (total, { size }) => total + size),
        };
      }),
      { concurrency: 4 },
    );
  }).pipe(Effect.withSpan("Engine.listImages"));

  const listImageTags: EngineShape["listImageTags"] = (repository) =>
    Effect.map(list("list images"), (images) =>
      tagsOf(images).filter((tag) => tag.startsWith(`${repository}:`)),
    );

  const removeImage: EngineShape["removeImage"] = Effect.fn("Engine.removeImage")(
    function* (ref, expectedDigest) {
      const operation = "remove image";
      const target = { kind: "image", id: ref } as const;
      const images = yield* named(operation, ref);
      if (images.some((image) => digestOf(image) !== (expectedDigest ?? digestOf(image)))) {
        return yield* EngineNotFound.make({ operation, ...target });
      }
      const filters = Arr.map(images, ({ name }) => `image==${name}`);
      const [user] = yield* Stream.runCollect(
        connection.stream(Api.Containers.ListStream, { filters }, { operation }),
      );
      if (user?.container !== undefined) {
        const detail = `Container ${user.container.id} uses the image ${ref}.`;
        return yield* EngineConflict.make({ operation, detail });
      }
      yield* Effect.forEach(
        images,
        (image) =>
          connection.call(
            Api.Images.Delete,
            // containerd refuses when the name has moved to another image meanwhile.
            { name: image.name, target: image.target, sync: true },
            { operation, target },
          ),
        { concurrency: 1, discard: true },
      );
    },
  );

  return { resolve, inspectImage, pullImage, loadImage, listImages, listImageTags, removeImage };
};
