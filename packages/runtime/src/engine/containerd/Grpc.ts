import * as GrpcGrpcJs from "@grpc/grpc-js";
import * as Cause from "effect/Cause";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  EngineBadRequest,
  EngineConflict,
  EngineError,
  type EngineFailure,
  EngineNotFound,
  EngineOffline,
} from "../EngineErrors.ts";
import type { Method } from "./ContainerdMessages.ts";
import type { Codec, Init } from "./Protobuf.ts";

export const NAMESPACE = "alloco";
export const DEFAULT_SOCKET = "/run/containerd/containerd.sock";
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const CALL_TIMEOUT = "30 seconds";

/** A lease the engine holds: what is created under it survives containerd's garbage collector. */
export const LeaseId = Schema.String.pipe(Schema.brand("LeaseId"));
export type LeaseId = typeof LeaseId.Type;

export interface Target {
  readonly kind: EngineNotFound["kind"];
  readonly id: string;
}

export interface Ask {
  readonly operation: string;
  readonly target?: Target;
  readonly lease?: LeaseId;
  /** `unbounded` for calls that wait on a container or a registry. */
  readonly timeout?: Duration.Input | "unbounded";
}

export interface Duplex<Request, Response> {
  readonly send: (message: Init<Request>) => Effect.Effect<void, EngineFailure>;
  readonly end: Effect.Effect<void>;
  readonly received: Queue.Dequeue<Response, EngineFailure | Cause.Done>;
}

export interface Connection {
  readonly call: <Request, Response>(
    method: Method<Request, Response>,
    request: Init<Request>,
    ask: Ask,
  ) => Effect.Effect<Response, EngineFailure>;
  readonly stream: <Request, Response>(
    method: Method<Request, Response>,
    request: Init<Request>,
    ask: Ask,
  ) => Stream.Stream<Response, EngineFailure>;
  readonly duplex: <Request, Response>(
    method: Method<Request, Response>,
    ask: Ask,
  ) => Effect.Effect<Duplex<Request, Response>, EngineFailure, Scope.Scope>;
}

const { status } = GrpcGrpcJs;
const OFFLINE = new Set([status.UNAVAILABLE, status.DEADLINE_EXCEEDED, status.CANCELLED]);
const CONFLICT = new Set([status.ALREADY_EXISTS, status.FAILED_PRECONDITION, status.ABORTED]);

const failureOf =
  ({ operation, target }: Ask) =>
  (error: GrpcGrpcJs.ServiceError): EngineFailure => {
    const { code, details: detail } = error;
    if (OFFLINE.has(code)) return EngineOffline.make({ operation, cause: error });
    if (CONFLICT.has(code)) return EngineConflict.make({ operation, detail });
    if (code === status.NOT_FOUND && target !== undefined) {
      return EngineNotFound.make({ operation, ...target });
    }
    return code === status.INVALID_ARGUMENT
      ? EngineBadRequest.make({ operation, detail })
      : EngineError.make({ operation, status: code, detail });
  };

const metadataOf = ({ lease }: Ask) => {
  const metadata = new GrpcGrpcJs.Metadata();
  metadata.set("containerd-namespace", NAMESPACE);
  if (lease !== undefined) metadata.set("containerd-lease", lease);
  return metadata;
};

const buffer = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const asIs = (bytes: Buffer) => bytes;

const encoded = <A>(codec: Codec<A>, message: Init<A>, { operation }: Ask) =>
  Result.mapError(Result.map(codec.encode(message), buffer), (error) =>
    EngineBadRequest.make({ operation, detail: error.message }),
  );

const decoded = <A>(codec: Codec<A>, bytes: Uint8Array, { operation }: Ask) =>
  Result.mapError(codec.decode(bytes), (error) =>
    EngineError.make({ operation, detail: error.message }),
  );

export const connect = Effect.fn("Containerd.connect")(function* (socketPath: string) {
  const client = yield* Effect.acquireRelease(
    Effect.sync(
      () =>
        new GrpcGrpcJs.Client(`unix://${socketPath}`, GrpcGrpcJs.credentials.createInsecure(), {
          "grpc.max_receive_message_length": MAX_MESSAGE_BYTES,
          "grpc.initial_reconnect_backoff_ms": 100,
          "grpc.max_reconnect_backoff_ms": 1000,
        }),
    ),
    (opened) => Effect.sync(() => opened.close()),
  );

  const call: Connection["call"] = (method, request, ask) => {
    const answer = Effect.fromResult(encoded(method.request, request, ask)).pipe(
      Effect.flatMap((message) =>
        Effect.callback<Buffer, EngineFailure>((resume) => {
          const pending = client.makeUnaryRequest(
            method.path,
            asIs,
            asIs,
            message,
            metadataOf(ask),
            (error, response) => {
              if (error !== null) return resume(Effect.fail(failureOf(ask)(error)));
              resume(Effect.succeed(response ?? Buffer.alloc(0)));
            },
          );
          return Effect.sync(() => pending.cancel());
        }),
      ),
      Effect.flatMap((bytes) => Effect.fromResult(decoded(method.response, bytes, ask))),
    );
    const { operation, timeout = CALL_TIMEOUT } = ask;
    return timeout === "unbounded"
      ? answer
      : Effect.timeoutOrElse(answer, {
          duration: timeout,
          orElse: () =>
            Effect.fail(
              EngineOffline.make({ operation, cause: `containerd did not answer ${method.path}` }),
            ),
        });
  };

  // Its async iterator ends cleanly on an error that follows the last message, so listen instead.
  const receive = <A>(
    source: GrpcGrpcJs.ClientReadableStream<Buffer> | GrpcGrpcJs.ClientDuplexStream<Buffer, Buffer>,
    codec: Codec<A>,
    ask: Ask,
    queue: Queue.Queue<A, EngineFailure | Cause.Done>,
  ) => {
    source.on("data", (bytes: Buffer) => {
      Result.match(decoded(codec, bytes, ask), {
        onFailure: (error) => {
          Queue.failCauseUnsafe(queue, Cause.fail(error));
          source.cancel();
        },
        onSuccess: (message) => Queue.offerUnsafe(queue, message),
      });
    });
    source.on("error", (error: GrpcGrpcJs.ServiceError) => {
      Queue.failCauseUnsafe(queue, Cause.fail(failureOf(ask)(error)));
    });
    source.on("end", () => {
      Queue.endUnsafe(queue);
    });
  };

  const stream: Connection["stream"] = (method, request, ask) =>
    Stream.callback((queue) =>
      Effect.flatMap(Effect.fromResult(encoded(method.request, request, ask)), (message) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const source = client.makeServerStreamRequest(
              method.path,
              asIs,
              asIs,
              message,
              metadataOf(ask),
            );
            receive(source, method.response, ask, queue);
            return source;
          }),
          (source) => Effect.sync(() => source.cancel()),
        ),
      ),
    );

  const duplex: Connection["duplex"] = Effect.fn("Containerd.duplex")(function* <Request, Response>(
    method: Method<Request, Response>,
    ask: Ask,
  ) {
    const received = yield* Queue.unbounded<Response, EngineFailure | Cause.Done>();
    const source = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const opened = client.makeBidiStreamRequest(method.path, asIs, asIs, metadataOf(ask));
        receive(opened, method.response, ask, received);
        return opened;
      }),
      // `end()` would leave containerd holding the stream until it restarts.
      (opened) => Effect.sync(() => opened.cancel()),
    );
    const send = (message: Init<Request>) =>
      Effect.flatMap(Effect.fromResult(encoded(method.request, message, ask)), (bytes) =>
        Effect.sync(() => {
          source.write(bytes);
        }),
      );
    const end = Effect.sync(() => {
      source.end();
    });
    return { send, end, received };
  });

  return { call, stream, duplex } satisfies Connection;
});
