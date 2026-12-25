import * as BunDatagramSocket from "@effect/platform-bun/BunDatagramSocket";
import * as BunSocket from "@effect/platform-bun/BunSocket";
import * as Arr from "effect/Array";
import * as Bytes from "effect/Bytes";
import { SecureRandom } from "effect/crypto";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Socket from "effect/socket/Socket";

import * as DnsWire from "./DnsWire.ts";

export interface Upstream {
  readonly address: string;
  readonly port: number;
}

export type Transport = "udp" | "tcp";

const DNS_PORT = 53;
/** What glibc reads from `resolv.conf` (`MAXNS`). */
const MAX_UPSTREAMS = 3;
const ATTEMPT_TIMEOUT = Duration.seconds(2);
const RESOLV_CONF = "/etc/resolv.conf";

export const nameservers = (resolvConf: string): ReadonlyArray<Upstream> =>
  Arr.take(
    Arr.flatMap(resolvConf.split("\n"), (line) => {
      const address = /^\s*nameserver\s+(?<address>\S+)/u.exec(line)?.groups?.["address"];
      return address !== undefined && Result.isSuccess(NetAddress.ipFromString(address))
        ? [{ address, port: DNS_PORT }]
        : [];
    }),
    MAX_UPSTREAMS,
  );

export const hostUpstreams = (fs: FileSystem.FileSystem) =>
  Effect.cachedWithTTL(
    fs.readFileString(RESOLV_CONF).pipe(
      Effect.map(nameservers),
      Effect.orElseSucceed((): ReadonlyArray<Upstream> => []),
    ),
    Duration.seconds(30),
  );

const newId = Effect.flatMap(SecureRandom.SecureRandom, (random) =>
  Effect.map(random.randomBytes(2), DnsWire.idOf),
);

const overUdp = Effect.fnUntraced(function* (query: DnsWire.Query, upstream: Upstream) {
  // Each query has a socket of its own, so its port is random and only `upstream` can answer it.
  // @effect-diagnostics-next-line experimentalApiUsage:off -- Effect has no other UDP socket.
  const socket = yield* BunDatagramSocket.make({ connect: upstream });
  const reader = yield* socket.reader;
  const writer = yield* socket.writer;
  const id = yield* newId;
  yield* writer.write({ payload: DnsWire.withId(query.bytes, id) });
  const answer: Effect.Effect<Uint8Array, Effect.Error<typeof reader.pull>> = Effect.flatMap(
    reader.pull,
    (datagrams) =>
      Option.match(
        Arr.findFirst(datagrams, ({ payload }) => DnsWire.answers(query, id, payload)),
        { onNone: () => answer, onSome: ({ payload }) => Effect.succeed(payload) },
      ),
  );
  return yield* answer;
}, Effect.scoped);

export const readFrame = (
  pull: Effect.Effect<ReadonlyArray<Uint8Array>, Socket.SocketError>,
  read: Uint8Array,
): Effect.Effect<{ readonly message: Uint8Array; readonly rest: Uint8Array }, Socket.SocketError> =>
  Option.match(DnsWire.takeFrame(read), {
    onNone: () =>
      Effect.flatMap(pull, (chunks) => readFrame(pull, Bytes.concat([read, ...chunks]))),
    onSome: Effect.succeed,
  });

const overTcp = Effect.fnUntraced(function* (query: DnsWire.Query, upstream: Upstream) {
  const socket = yield* BunSocket.makeNet({ host: upstream.address, port: upstream.port });
  const pull = yield* Socket.readerBytes(socket);
  const writer = yield* socket.writer;
  const id = yield* newId;
  yield* writer.write(DnsWire.frame(DnsWire.withId(query.bytes, id)));
  const { message } = yield* readFrame(pull, new Uint8Array());
  return message;
}, Effect.scoped);

const answered = <E, R>(ask: Effect.Effect<Uint8Array, E, R>) =>
  Effect.option(Effect.timeout(ask, ATTEMPT_TIMEOUT));

export const forward = Effect.fn("DnsForwarder.forward")(function* (
  query: DnsWire.Query,
  transport: Transport,
  upstreams: ReadonlyArray<Upstream>,
) {
  for (const upstream of upstreams) {
    const response = yield* transport === "udp"
      ? answered(overUdp(query, upstream))
      : answered(overTcp(query, upstream));
    if (Option.isSome(response)) {
      return Option.some(DnsWire.withId(response.value, DnsWire.idOf(query.bytes)));
    }
  }
  return Option.none();
});
