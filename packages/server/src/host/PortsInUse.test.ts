import * as NodeDgram from "node:dgram";
import * as NodeNet from "node:net";

import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Host from "./Host.ts";
import * as Proc from "./Proc.ts";

const UDP = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops
 1031: 00000000:14E9 00000000:0000 07 00000000:00000000 00:00000000 00000000   108        0 17913 2 0000000000000000 0
 1032: 0100007F:A3F2 0100007F:0035 01 00000000:00000000 00:00000000 00000000  1000        0 17914 2 0000000000000000 0
`;

it("reads every bound UDP port, connected or not", () => {
  assert.deepStrictEqual(Proc.boundUdpPorts(UDP), new Set([5353, 41_970]));
});

/** A real TCP listener and a real UDP socket on loopback, held until the scope closes. */
const listen = Effect.acquireRelease(
  Effect.callback<{ readonly tcp: NodeNet.Server; readonly udp: NodeDgram.Socket }, Error>(
    (resume) => {
      const tcp = NodeNet.createServer();
      const udp = NodeDgram.createSocket("udp4");
      tcp.once("error", (error) => resume(Effect.fail(error)));
      tcp.listen(0, "127.0.0.1", () =>
        udp.bind(0, "127.0.0.1", () => resume(Effect.succeed({ tcp, udp }))),
      );
    },
  ),
  ({ tcp, udp }) =>
    Effect.callback<void>((resume) => {
      udp.close(() => tcp.close(() => resume(Effect.void)));
    }),
);

it.live("finds the ports processes on this host hold, from the live /proc", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { tcp, udp } = yield* listen;
      const tcpAddress = tcp.address();
      if (typeof tcpAddress !== "object" || tcpAddress === null) {
        return yield* Effect.die("no TCP listener address");
      }
      const host = yield* Effect.map(Layer.build(Host.layer()), Context.get(Host.Host));
      const inUse = yield* host.portsInUse;
      assert.isTrue(inUse.tcp.has(tcpAddress.port), `tcp ${tcpAddress.port} listening`);
      assert.isTrue(inUse.udp.has(udp.address().port), `udp ${udp.address().port} bound`);
    }),
  ),
);
