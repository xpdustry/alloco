import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as ImageReference from "@alloco/core/images/ImageReference.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Pull from "effect/Pull";
import * as Queue from "effect/Queue";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import {
  EngineConflict,
  EngineError,
  type EngineFailure,
  EngineNotFound,
} from "../EngineErrors.ts";
import type { EngineShape, ImageInspect, RegistryAuth } from "../EngineTypes.ts";
import {
  type Any,
  AUTH_CREDENTIALS,
  AuthRequest,
  AuthResponse,
  Containers,
  Content,
  Data,
  type Image,
  ImageImportStream,
  Images,
  ImageStore,
  OCIRegistry,
  Streaming,
  StreamInit,
  Transfer,
  WindowUpdate,
} from "./ContainerdMessages.ts";
import type * as Grpc from "./Grpc.ts";
import { withLease } from "./Leases.ts";
import * as Oci from "./Oci.ts";
import type { Codec, Init } from "./Protobuf.ts";
import { hostOf, parseReference } from "./Registry.ts";
import { SNAPSHOTTER } from "./Snapshots.ts";

const PULL_TIMEOUT = "1 hour";
const LOAD_TIMEOUT = "1 hour";
const OPEN_TIMEOUT = "30 seconds";
const MAX_DATA_BYTES = 32 * 1024;

export interface Resolved {
  readonly name: string;
  readonly config: Oci.ContainerConfig;
  readonly chainId: string;
}

/** The snapshot key containerd unpacks layers to (OCI image spec, "Layer ChainID"). */
export const chainIdOf = (diffIds: ReadonlyArray<string>) =>
  Arr.reduce(diffIds, "", (parent, diff) =>
    parent === "" ? diff : `sha256:${Crypto.sha256Hex(`${parent} ${diff}`)}`,
  );

const pack = <A>(operation: string, codec: Codec<A>, message: Init<A>) =>
  Effect.fromResult(codec.encode(message)).pipe(
    Effect.mapBoth({
      onSuccess: (value) => ({ type_url: codec.typeName, value }),
      onFailure: (error) => EngineError.make({ operation, detail: error.message }),
    }),
  );

const fullName = ({ domain, path, tag, digest }: ImageReference.ImageReference) => {
  const version = tag === undefined && digest === undefined ? "latest" : tag;
  return (
    `${domain}/${path}` +
    (version === undefined ? "" : `:${version}`) +
    (digest === undefined ? "" : `@${digest}`)
  );
};

/** Where operators configure registry mirrors. containerd 2.4 ignores `config_path` for transfers. */
const HOSTS_DIR = "/etc/containerd/certs.d";

const digestOf = (image: Image) => image.target?.digest ?? "";

const referencesOf = (images: ReadonlyArray<Image>) =>
  Arr.flatMap(images, (image) =>
    Option.toArray(
      Option.map(Option.getSuccess(ImageReference.parse(image.name)), (reference) => ({
        image,
        reference,
      })),
    ),
  );

const tagsOf = (images: ReadonlyArray<Image>) =>
  Arr.flatMap(referencesOf(images), ({ reference }) =>
    reference.tag === undefined
      ? []
      : [ImageReference.familiar({ ...reference, digest: undefined })],
  );

const repoDigestsOf = (images: ReadonlyArray<Image>) =>
  Arr.dedupe(
    Arr.map(referencesOf(images), ({ image, reference }) =>
      ImageReference.pinnedTo(reference, digestOf(image)),
    ),
  );

export const make = (dependencies: {
  readonly connection: Grpc.Connection;
  readonly architecture: string;
  readonly resolveImage: (ref: string, auth: RegistryAuth) => Effect.Effect<string, EngineFailure>;
}) => {
  const { connection, architecture, resolveImage } = dependencies;
  const list = (operation: string, filters: ReadonlyArray<string> = []) =>
    Effect.map(connection.call(Images.List, { filters }, { operation }), ({ images }) => images);

  const withDigest = (operation: string, digest: string) =>
    list(operation, [`target.digest==${digest}`]);

  /** Every name of the image `ref` stands for: a tag, a digest in its repository, or an ID. */
  const named = Effect.fnUntraced(function* (operation: string, ref: string) {
    const missing = EngineNotFound.make({ operation, kind: "image", id: ref });
    if (Oci.isDigest(ref)) {
      const images = yield* withDigest(operation, ref);
      return images.length === 0 ? yield* missing : images;
    }
    const reference = yield* parseReference(operation, ref);
    const stored = yield* list(operation, [`name==${fullName(reference)}`]);
    if (stored.length > 0 || reference.digest === undefined) {
      return stored.length === 0 ? yield* missing : stored;
    }
    const holders = yield* withDigest(operation, reference.digest);
    const pinned = Arr.filter(
      referencesOf(holders),
      ({ reference: each }) => each.domain === reference.domain && each.path === reference.path,
    );
    return pinned.length === 0 ? yield* missing : Arr.map(pinned, ({ image }) => image);
  });

  const read = Effect.fnUntraced(function* (operation: string, digest: string) {
    const chunks = yield* connection
      .stream(
        Content.Read,
        { digest, size: Oci.MAX_DOCUMENT_BYTES },
        { operation, target: { kind: "image", id: digest } },
      )
      .pipe(
        Stream.map(({ data }) => data),
        Stream.decodeText,
        Stream.runCollect,
      );
    return Arr.join(chunks, "");
  });

  const unreadable = (operation: string, digest: string) => (error: { readonly message: string }) =>
    EngineError.make({ operation, detail: `${digest} is unreadable: ${error.message}` });

  const document = (operation: string, digest: string) =>
    Effect.flatMap(read(operation, digest), (text) =>
      Effect.mapError(Oci.decodeDocument(text), unreadable(operation, digest)),
    );

  const manifest = Effect.fnUntraced(function* (operation: string, image: Image) {
    const top = yield* document(operation, digestOf(image));
    if (top.manifests === undefined) return top;
    const own = Oci.manifestFor(top.manifests, architecture);
    if (Option.isNone(own)) {
      return yield* EngineError.make({
        operation,
        detail: `${image.name} has no image for linux/${architecture}`,
      });
    }
    return yield* document(operation, own.value.digest);
  });

  const config = Effect.fnUntraced(function* (operation: string, image: Image) {
    const { config: descriptor } = yield* manifest(operation, image);
    if (descriptor === undefined) {
      return yield* EngineError.make({ operation, detail: `${image.name} has no config` });
    }
    return yield* Effect.flatMap(read(operation, descriptor.digest), (text) =>
      Effect.mapError(Oci.decodeConfig(text), unreadable(operation, descriptor.digest)),
    );
  });

  const first = Effect.fnUntraced(function* (operation: string, ref: string) {
    const images = yield* named(operation, ref);
    const image = images[0];
    return image === undefined
      ? yield* EngineNotFound.make({ operation, kind: "image", id: ref })
      : image;
  });

  const resolve = Effect.fnUntraced(function* (operation: string, ref: string) {
    const image = yield* first(operation, ref);
    const found = yield* config(operation, image);
    return {
      name: image.name,
      config: found.config ?? {},
      chainId: chainIdOf(found.rootfs.diff_ids),
    } satisfies Resolved;
  });

  const inspectImage: EngineShape["inspectImage"] = Effect.fn("Engine.inspectImage")(
    function* (ref) {
      const operation = "inspect image";
      const image = yield* first(operation, ref);
      const [found, names] = yield* Effect.all(
        [config(operation, image), withDigest(operation, digestOf(image))],
        { concurrency: "unbounded" },
      );
      const { User, Entrypoint, Cmd, Volumes } = found.config ?? {};
      return {
        id: digestOf(image),
        repoDigests: repoDigestsOf(names),
        volumes: Record.keys(Volumes ?? {}),
        user: User ?? "",
        entrypoint: Entrypoint ?? [],
        cmd: Cmd ?? [],
      } satisfies ImageInspect;
    },
  );

  /** Opens a stream that a `Transfer` can name. */
  const openStream = Effect.fnUntraced(function* (operation: string, prefix: string) {
    const id = `${prefix}-${Crypto.randomHex(16)}`;
    const stream = yield* connection.duplex(Streaming.Stream, { operation });
    const init = yield* pack(operation, StreamInit, { id });
    yield* stream.send(init);
    const ended = EngineError.make({ operation, detail: "containerd ended the stream" });
    const next = Queue.take(stream.received).pipe(
      Effect.catchTags({ Done: () => Effect.fail(ended) }),
    );
    // containerd acknowledges the stream once `Transfer` can name it.
    yield* Effect.timeoutOrElse(next, {
      duration: OPEN_TIMEOUT,
      orElse: () =>
        EngineError.make({
          operation,
          detail: `containerd did not open a stream within ${OPEN_TIMEOUT}`,
        }),
    });
    return { ...stream, id, next };
  });

  /** Answers containerd's requests for credentials with `auth`, for the reference's registry alone. */
  const credentials = Effect.fnUntraced(function* (
    operation: string,
    reference: ImageReference.ImageReference,
    auth: RegistryAuth,
  ) {
    const stream = yield* openStream(operation, "auth");
    const own = new Set([reference.domain, hostOf(reference)]);
    const answer = Effect.fnUntraced(function* (request: Any) {
      const asked = yield* Effect.fromResult(AuthRequest.decode(request.value)).pipe(
        Effect.mapError((error) => EngineError.make({ operation, detail: error.message })),
      );
      const response = own.has(asked.host)
        ? {
            authType: AUTH_CREDENTIALS,
            username: auth.username,
            secret: Redacted.value(auth.password),
          }
        : {};
      const message = yield* pack(operation, AuthResponse, response);
      yield* stream.send(message);
    });
    return { id: stream.id, answers: Loops.each(Stream.fromQueue(stream.received), answer) };
  });

  const pullImage: EngineShape["pullImage"] = Effect.fn("Engine.pullImage")(function* (ref, auth) {
    const operation = "pull image";
    const reference = yield* parseReference(operation, ref);
    const name = fullName(reference);
    // containerd sends the password to whichever token service the registry names.
    if (auth !== undefined) yield* resolveImage(ref, auth);
    const platform = { os: "linux", architecture };
    const transfer = Effect.fnUntraced(function* (lease: Grpc.LeaseId, authStream?: string) {
      const source = yield* pack(operation, OCIRegistry, {
        reference: name,
        resolver: {
          host_dir: HOSTS_DIR,
          ...(authStream === undefined ? {} : { auth_stream: authStream }),
        },
      });
      const destination = yield* pack(operation, ImageStore, {
        name,
        platforms: [platform],
        unpacks: [{ platform, snapshotter: SNAPSHOTTER }],
      });
      yield* connection.call(
        Transfer.Transfer,
        { source, destination },
        { operation, lease, target: { kind: "image", id: ref }, timeout: PULL_TIMEOUT },
      );
    });
    yield* withLease(connection, operation, (lease): Effect.Effect<void, EngineFailure> =>
      auth === undefined
        ? transfer(lease)
        : Effect.scoped(
            Effect.flatMap(credentials(operation, reference, auth), ({ id, answers }) =>
              Effect.raceFirst(transfer(lease, id), Effect.andThen(answers, Effect.never)),
            ),
          ),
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
    const granted = Effect.flatMap(stream.next, ({ value }) =>
      Effect.mapBoth(Effect.fromResult(WindowUpdate.decode(value)), {
        onSuccess: ({ update }) => {
          window += update;
        },
        onFailure: (error) => EngineError.make({ operation, detail: error.message }),
      }),
    );
    const sendAll = Effect.fnUntraced(function* (chunk: Uint8Array) {
      let rest = chunk;
      while (rest.length > 0) {
        while (window <= 0) yield* granted;
        const data = rest.subarray(0, Math.min(window, MAX_DATA_BYTES));
        const message = yield* pack(operation, Data, { data });
        yield* stream.send(message);
        window -= data.length;
        rest = rest.subarray(data.length);
      }
    });
    return { id: stream.id, sent: Effect.andThen(Loops.each(archive, sendAll), stream.end) };
  });

  const loadImage: EngineShape["loadImage"] = Effect.fn("Engine.loadImage")(function* <E>(
    ref: string,
    archive: Stream.Stream<Uint8Array, E>,
  ) {
    const operation = "load image";
    const reference = yield* parseReference(operation, ref);
    const name = fullName(reference);
    const platform = { os: "linux", architecture };
    const destination = yield* pack(operation, ImageStore, {
      platforms: [platform],
      extra_references: [{ name, is_prefix: true }],
      unpacks: [{ platform, snapshotter: SNAPSHOTTER }],
    });
    // An archive may start long after the load does, and the lease and the transfer both expire.
    const pull = yield* Stream.toPull(archive);
    const first = yield* Pull.catchDone(pull, () =>
      EngineError.make({ operation, detail: `The archive for ${ref} is empty.` }),
    );
    const flowing = Stream.concat(Stream.fromArray(first), Stream.fromPull(Effect.succeed(pull)));
    yield* withLease(connection, operation, (lease) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { id, sent } = yield* feed(operation, flowing);
          const source = yield* pack(operation, ImageImportStream, { stream: id });
          const transfer = connection.call(
            Transfer.Transfer,
            { source, destination },
            { operation, lease, timeout: LOAD_TIMEOUT },
          );
          yield* Effect.raceFirst(transfer, Effect.andThen(sent, Effect.never));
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
    const all = yield* list(operation);
    const byDigest = Arr.groupBy(all, digestOf);
    return yield* Effect.forEach(
      Record.toEntries(byDigest),
      Effect.fnUntraced(function* ([id, images]) {
        const { layers = [] } = yield* manifest(operation, images[0]).pipe(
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
      Arr.filter(tagsOf(images), Str.startsWith(`${repository}:`)),
    );

  const removeImage: EngineShape["removeImage"] = Effect.fn("Engine.removeImage")(
    function* (ref, expectedDigest) {
      const operation = "remove image";
      const images = yield* named(operation, ref);
      if (
        expectedDigest !== undefined &&
        images.some((image) => digestOf(image) !== expectedDigest)
      ) {
        return yield* EngineNotFound.make({ operation, kind: "image", id: ref });
      }
      const users = yield* Stream.runCollect(
        connection.stream(
          Containers.ListStream,
          { filters: Arr.map(images, ({ name }) => `image==${name}`) },
          { operation },
        ),
      );
      const user = users[0]?.container;
      if (user !== undefined) {
        return yield* EngineConflict.make({
          operation,
          detail: `Container ${user.id} uses the image ${ref}.`,
        });
      }
      yield* Effect.forEach(
        images,
        ({ name, target }) => {
          if (target === undefined || !Oci.isDigest(target.digest)) {
            return EngineError.make({
              operation,
              detail: `Image ${name} has no valid target digest.`,
            });
          }
          return connection.call(
            Images.Delete,
            { name, target, sync: true },
            { operation, target: { kind: "image", id: ref } },
          );
        },
        { concurrency: 1, discard: true },
      );
    },
  );

  return { resolve, inspectImage, pullImage, loadImage, listImages, listImageTags, removeImage };
};
