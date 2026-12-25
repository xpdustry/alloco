import * as BunDatagramSocket from "@effect/platform-bun/BunDatagramSocket";
import * as BunSocket from "@effect/platform-bun/BunSocket";
import * as BunSocketServer from "@effect/platform-bun/BunSocketServer";
import * as Bytes from "effect/Bytes";
import * as Effect from "effect/Effect";
import * as Socket from "effect/socket/Socket";

const HELLO = new TextEncoder().encode("hello");
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** Answers each message over TCP and UDP with the server's name and the message. */
export const serve = Effect.fn("TestEcho.serve")(function* (
  name: string,
  at: { readonly address: string; readonly port: number },
) {
  const named = (payload: Uint8Array) =>
    Bytes.concat([new TextEncoder().encode(`${name}: `), payload]);
  const server = yield* BunSocketServer.make({ host: at.address, port: at.port });
  const echo = Effect.fnUntraced(function* (client: Socket.Socket) {
    const pull = yield* Socket.readerBytes(client);
    const writer = yield* client.writer;
    const answer = Effect.flatMap(pull, (received) => writer.write(named(Bytes.concat(received))));
    return yield* Effect.forever(answer);
  }, Effect.scoped);
  yield* Effect.forkScoped(server.run((client) => Effect.ignore(echo(client))));

  // @effect-diagnostics-next-line experimentalApiUsage:off -- Effect has no other UDP socket.
  const socket = yield* BunDatagramSocket.make({ bind: at });
  const reader = yield* socket.reader;
  const writer = yield* socket.writer;
  yield* reader.pull.pipe(
    Effect.flatMap((received) =>
      Effect.forEach(
        received,
        ({ payload, address }) => writer.write({ payload: named(payload), address }),
        { concurrency: 1, discard: true },
      ),
    ),
    Effect.forever,
    Effect.forkScoped,
  );
});

/** Sends each text over one TCP connection, which stays open for the scope. */
export const converse = Effect.fn("TestEcho.converse")(function* (host: string, port: number) {
  const socket = yield* BunSocket.makeNet({ host, port });
  const pull = yield* Socket.readerBytes(socket);
  const { write } = yield* socket.writer;
  return (message: string) =>
    Effect.andThen(
      write(message),
      Effect.map(pull, (chunks) => text(Bytes.concat(chunks))),
    );
});

const answered = <E, R>(ask: Effect.Effect<Uint8Array, E, R>) =>
  ask.pipe(
    Effect.timeout("1 second"),
    Effect.match({ onSuccess: text, onFailure: () => "no answer" }),
  );

export const askTcp = (host: string, port: number) =>
  answered(
    Effect.gen(function* () {
      const socket = yield* BunSocket.makeNet({ host, port });
      const pull = yield* Socket.readerBytes(socket);
      const writer = yield* socket.writer;
      yield* writer.write(HELLO);
      return yield* Effect.map(pull, Bytes.concat);
    }).pipe(Effect.scoped),
  );

export const askUdp = (address: string, port: number) =>
  answered(
    Effect.gen(function* () {
      // @effect-diagnostics-next-line experimentalApiUsage:off -- Effect has no other UDP socket.
      const socket = yield* BunDatagramSocket.make({ connect: { address, port } });
      const reader = yield* socket.reader;
      const writer = yield* socket.writer;
      yield* writer.write({ payload: HELLO });
      return Bytes.concat((yield* reader.pull).map(({ payload }) => payload));
    }).pipe(Effect.scoped),
  );
