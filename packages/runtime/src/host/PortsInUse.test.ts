import * as NodeDgram from "node:dgram";
import * as NodeNet from "node:net";

import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Host from "./Host.ts";
import * as Proc from "./Proc.ts";

// In the kernel's `/proc/net/udp{,6}` layout: a resolver on 53, a game on 6567, and outbound flows.
const UDP = `   sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops
  116: 3500007F:0035 00000000:0000 07 00000000:00000000 00:00000000 00000000   991        0 21530 2 0000000000000000 0
  639: 00000000:19A7 00000000:0000 07 00000000:00000000 00:00000000 00000000  1000        0 88211 2 0000000000000000 0
 1032: 0100007F:A3F2 3500007F:0035 01 00000000:00000000 00:00000000 00000000  1000        0 17914 2 0000000000000000 0
 2048: 0501A8C0:E2B4 0101A8C0:0035 01 00000000:00000000 00:00000000 00000000     0        0 90120 2 0000000000000000 0
`;

const UDP6 = `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops
  639: 00000000000000000000000000000000:19A7 00000000000000000000000000000000:0000 07 00000000:00000000 00:00000000 00000000  1000        0 88212 2 0000000000000000 0
  901: 00000000000000000000000001000000:8E3D 00000000000000000000000001000000:0035 01 00000000:00000000 00:00000000 00000000  1000        0 90433 2 0000000000000000 0
 1412: 0000000000000000FFFF00000501A8C0:C001 0000000000000000FFFF00000101A8C0:0D3D 01 00000000:00000000 00:00000000 00000000  1000        0 90501 2 0000000000000000 0
`;

it("reads bound UDP ports, not the ephemeral ports of connected client sockets", () => {
  assert.deepStrictEqual(Proc.boundUdpPorts(UDP), new Set([53, 6567]));
  assert.deepStrictEqual(Proc.boundUdpPorts(UDP6), new Set([6567]));
});

/**
 * A real TCP listener, a real UDP socket and a UDP client connected to it, all on loopback, held
 * until the scope closes.
 */
const listen = Effect.acquireRelease(
  Effect.callback<
    {
      readonly tcp: NodeNet.Server;
      readonly udp: NodeDgram.Socket;
      readonly client: NodeDgram.Socket;
    },
    Error
  >((resume) => {
    const tcp = NodeNet.createServer();
    const udp = NodeDgram.createSocket("udp4");
    const client = NodeDgram.createSocket("udp4");
    tcp.once("error", (error) => resume(Effect.fail(error)));
    tcp.listen(0, "127.0.0.1", () =>
      udp.bind(0, "127.0.0.1", () =>
        client.connect(udp.address().port, "127.0.0.1", () =>
          resume(Effect.succeed({ tcp, udp, client })),
        ),
      ),
    );
  }),
  ({ tcp, udp, client }) =>
    Effect.callback<void>((resume) => {
      client.close(() => udp.close(() => tcp.close(() => resume(Effect.void))));
    }),
);

it.live("finds the ports processes on this host hold, from the live /proc", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { tcp, udp, client } = yield* listen;
      const tcpAddress = tcp.address();
      if (typeof tcpAddress !== "object" || tcpAddress === null) {
        return yield* Effect.die("no TCP listener address");
      }
      const host = yield* Effect.map(Layer.build(Host.layer()), Context.get(Host.Host));
      const inUse = yield* host.portsInUse;
      assert.isTrue(inUse.tcp.has(tcpAddress.port), `tcp ${tcpAddress.port} listening`);
      assert.isTrue(inUse.udp.has(udp.address().port), `udp ${udp.address().port} bound`);
      const outbound = client.address().port;
      assert.isFalse(inUse.udp.has(outbound), `udp ${outbound} only connected out`);
    }),
  ),
);
