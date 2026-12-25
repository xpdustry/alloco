import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as Native from "../../host/Native.ts";
import { EngineError, type EngineFailure } from "../EngineErrors.ts";
import type { Method } from "./ContainerdMessages.ts";
import type * as Grpc from "./Grpc.ts";
import type { Init } from "./Protobuf.ts";

interface Handler {
  readonly path: string;
  readonly answer: (request: Uint8Array) => Effect.Effect<Uint8Array, EngineFailure>;
}

export const on = <Request, Response>(
  { path, request, response }: Method<Request, Response>,
  answer: (request: Request) => Effect.Effect<Init<Response>, EngineFailure>,
): Handler => ({
  path,
  answer: (bytes) =>
    Effect.map(answer(Result.getOrThrow(request.decode(bytes))), (message) =>
      Result.getOrThrow(response.encode(message)),
    ),
});

export const make = (
  handlers: ReadonlyArray<Handler>,
  streamed: ReadonlyArray<Uint8Array> = [],
) => {
  const calls: Array<string> = [];
  const call: Grpc.Connection["call"] = (method, request, { operation }) =>
    Effect.suspend(() => {
      calls.push(method.path.slice(method.path.lastIndexOf("/") + 1));
      const handler = handlers.find(({ path }) => path === method.path);
      if (handler === undefined) {
        return EngineError.make({ operation, detail: `${method.path} has no answer` });
      }
      return Effect.map(
        handler.answer(Result.getOrThrow(method.request.encode(request))),
        (bytes) => Result.getOrThrow(method.response.decode(bytes)),
      );
    });
  const duplex = Effect.fnUntraced(function* <Request, Response>({
    response,
  }: Method<Request, Response>) {
    const received = yield* Queue.unbounded<Response, EngineFailure | Cause.Done>();
    yield* Effect.forEach(
      streamed,
      (bytes) => Queue.offer(received, Result.getOrThrow(response.decode(bytes))),
      { concurrency: 1, discard: true },
    );
    return { send: () => Effect.void, end: Effect.void, received };
  });
  const connection: Grpc.Connection = { call, duplex, stream: () => Stream.empty };
  return { connection, calls };
};

const done = { ok: true, value: undefined } as const;

export const libc = (changes: Partial<Native.ContainerLibc>): Native.ContainerLibc => ({
  makeFifo: () => done,
  openFifo: () => ({ ok: false, errno: 2 }),
  writeFifo: () => ({ ok: true, value: 0 }),
  mountReadOnly: () => done,
  unmount: () => done,
  removeEmptyDir: () => done,
  setProjectQuota: () => done,
  openRoot: () => ({ ok: true, value: Native.AT_FDCWD }),
  openInRoot: () => ({ ok: false, errno: 2 }),
  close: () => done,
  ...changes,
});
