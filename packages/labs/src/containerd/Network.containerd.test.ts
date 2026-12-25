import { ContainerdEngine } from "@alloco/runtime/engine/containerd/ContainerdEngine.ts";
import {
  type ContainerId,
  NetworkId,
  type RuntimeContainer,
} from "@alloco/runtime/engine/EngineTypes.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { create, CTR, eventually, exec, Live, serverSpec, sh, yields } from "./EngineLab.ts";

const RED = { name: "lab-red", kind: "project-network", subnet: "10.88.1.0/24" } as const;
const BLUE = { name: "lab-blue", kind: "project-network", subnet: "10.88.2.0/24" } as const;
const DUAL = {
  name: "lab-dual",
  kind: "project-network",
  subnet: "10.88.3.0/24",
  ipv6: { subnet: "fd0a:88:3::/64" },
} as const;
const PORT = 28_080;
/** Another machine: a namespace routed through the host. */
const OUTSIDE = "198.51.100.2";
const HOST = "198.51.100.1";

type Network = Extract<RuntimeContainer, { readonly kind: "server" }>["network"];

/** Greets every connection on 8080 with `name`, and prints each. */
const greeter = Effect.fnUntraced(function* (
  name: string,
  network: Network,
  ports: ReadonlyArray<{ readonly hostPort: number }> = [],
) {
  const engine = yield* ContainerdEngine;
  const id = yield* create(
    serverSpec(`echo up; while :; do echo ${name} | nc -l -p 8080 >/dev/null; echo served; done`, {
      name: `lab-${name}`,
      network,
      streamsOutput: false,
      ports: ports.map(({ hostPort }) => ({
        containerPort: 8080,
        protocol: "tcp",
        hostIp: "0.0.0.0",
        hostPort,
      })),
    }),
  );
  yield* engine.startContainer(id);
  return id;
});

const ask = (from: ContainerId, host: string) =>
  Effect.map(exec(from, `nc -w 2 ${host} 8080 </dev/null 2>/dev/null || echo refused`), (ran) =>
    ran.stdout === "" ? "refused" : ran.stdout,
  );

const outside = Effect.acquireRelease(
  sh(`ip netns del lab-out 2>/dev/null; ip netns add lab-out
ip link add lab-h type veth peer name lab-o netns lab-out
ip addr add ${HOST}/30 dev lab-h && ip link set lab-h up
ip -n lab-out addr add ${OUTSIDE}/30 dev lab-o && ip -n lab-out link set lab-o up
ip -n lab-out route add default via ${HOST}`),
  () => sh("ip netns del lab-out"),
);

const fromOutside = (address: string, port: number) =>
  sh(
    `ip netns exec lab-out timeout 2 bash -c 'exec 3<>/dev/tcp/${address}/${port} && head -n 1 <&3' 2>/dev/null || echo refused`,
  );

const networks = Effect.gen(function* () {
  const engine = yield* ContainerdEngine;
  yield* Effect.forEach(
    [RED, BLUE, DUAL],
    (spec) =>
      Effect.acquireRelease(engine.createNetwork(spec), (id) =>
        Effect.orDie(engine.removeNetwork(id)),
      ),
    { concurrency: 1 },
  );
});

layer(Live, { excludeTestServices: true, timeout: "3 minutes" })("containerd networks", (it) => {
  it.effect("connects a project by name and keeps projects apart", () =>
    Effect.gen(function* () {
      const engine = yield* ContainerdEngine;
      yield* networks;
      const web = yield* greeter("web", {
        mode: "bridge",
        network: RED.name,
        ipv4Address: "10.88.1.10",
        aliases: ["web"],
      });
      const db = yield* greeter("db", {
        mode: "bridge",
        network: RED.name,
        aliases: ["db", "postgres"],
      });
      const other = yield* greeter("other", { mode: "bridge", network: BLUE.name });

      yield* yields(
        eventually(ask(db, "web"), (said) => said === "web"),
        "web",
      );
      yield* yields(ask(web, "postgres"), "db");
      yield* yields(ask(db, "lab-web"), "web");
      yield* yields(ask(db, "10.88.1.10"), "web");
      yield* yields(ask(other, "web"), "refused");
      yield* yields(ask(other, "10.88.1.10"), "refused");
      const { stdout: files } = yield* exec(web, "cat /etc/resolv.conf /etc/hosts; hostname -i");
      assert.include(files, "nameserver 10.88.1.1\n");
      assert.match(files, /\n10\.88\.1\.10\t\w+\n/u);
      const { stdout: resolved } = yield* exec(web, "nslookup -type=a one.one.one.one | tail -n 3");
      assert.match(resolved, /1\.(?:0\.0|1\.1)\.1/u);
      const { stdout: sysctl } = yield* exec(
        web,
        "cat /proc/sys/net/ipv4/ip_unprivileged_port_start; ls /sys/class/net",
      );
      assert.strictEqual(sysctl, "0\neth0\nlo");

      const { networks: traffic } = yield* engine.stats(web);
      assert.isAbove(traffic.rxBytes, 0);
      assert.isAbove(traffic.txBytes, 0);
      const { containers } = yield* engine.inspectNetwork(NetworkId.make(RED.name));
      assert.sameMembers([...containers], [web, db]);
    }),
  );

  it.effect("publishes ports to other machines, and moves one between containers at once", () =>
    Effect.gen(function* () {
      const engine = yield* ContainerdEngine;
      yield* networks;
      yield* outside;
      const first = yield* greeter("first", { mode: "bridge", network: RED.name }, [
        { hostPort: PORT },
      ]);
      yield* yields(
        eventually(fromOutside(HOST, PORT), (said) => said === "first"),
        "first",
      );
      const { networks: own } = yield* engine.inspectContainer(first);
      const address = Object.values(own)[0]?.ipv4Address ?? "";
      assert.match(address, /^10\.88\.1\./u);
      yield* yields(fromOutside(address, 8080), "refused");

      const second = yield* greeter("second", { mode: "bridge", network: RED.name });
      yield* eventually(ask(first, "lab-second"), (said) => said === "second");
      const port = {
        containerPort: 8080,
        protocol: "tcp",
        hostIp: "0.0.0.0",
        hostPort: PORT,
      } as const;
      yield* engine.publishPorts(second, [port], { replaces: first });
      yield* yields(fromOutside(HOST, PORT), "second");
      yield* engine.stopContainer(first, { timeoutSeconds: 0 });
      yield* yields(
        eventually(fromOutside(HOST, PORT), (said) => said !== "refused"),
        "second",
      );
      yield* engine.stopContainer(second, { timeoutSeconds: 0 });
      yield* yields(fromOutside(HOST, PORT), "refused");
    }),
  );

  it.effect(
    "keeps a `localhost` connection whole while its port moves, over IPv4 to its containers",
    () =>
      Effect.gen(function* () {
        const engine = yield* ContainerdEngine;
        yield* networks;
        const port = {
          containerPort: 8080,
          protocol: "tcp",
          hostIp: "::",
          hostPort: PORT,
        } as const;
        const answering = Effect.fnUntraced(function* (name: string, ports: Array<typeof port>) {
          const session = `read -r a; echo ${name} $a; read -r b; echo ${name} $b; cat; seq 100000`;
          const id = yield* create(
            serverSpec(`exec nc -lk -s 0.0.0.0 -p 8080 -e sh -c '${session}'`, {
              name: `lab-${name}`,
              network: { mode: "bridge", network: DUAL.name },
              ports,
            }),
          );
          yield* engine.startContainer(id);
          return id;
        });
        const first = yield* answering("first", [port]);
        const second = yield* answering("second", []);
        const path = yield* Effect.acquireRelease(sh("mktemp -d"), (dir) => sh(`rm -r ${dir}`));
        const client = (name: string) =>
          sh(`python3 -c '
import os, socket, sys, time
for _ in range(100):
    try:
        s = socket.create_connection(("::1", ${PORT}), 10); s.sendall(b"one\\n"); f = s.makefile("rb"); said = f.readline()
        if said: break
    except OSError: pass
    time.sleep(0.1)
open("${path}/${name}.open", "w").close()
while not os.path.exists("${path}/moved"): time.sleep(0.05)
s.sendall(b"two\\n"); s.shutdown(socket.SHUT_WR)
rest = f.read().split()
print(said.decode().strip(), b" ".join(rest[:2]).decode(), len(rest) - 2)'`);
        const held = yield* Effect.forkScoped(client("held"));
        yield* eventually(sh(`ls ${path}/held.open`), Boolean);
        yield* engine.publishPorts(second, [port], { replaces: first });
        yield* sh(`touch ${path}/moved`);
        yield* yields(Fiber.join(held), "first one first two 100000");
        yield* yields(client("fresh"), "second one second two 100000");
      }),
  );

  it.effect("leaves nothing of a container that ended by itself", () =>
    Effect.gen(function* () {
      const engine = yield* ContainerdEngine;
      yield* networks;
      const bridge = yield* sh("ip -o -4 addr show to 10.88.1.1/32 | awk '{ print $2 }'");
      assert.notStrictEqual(bridge, "");
      const links = sh(`ip -o link show master ${bridge} | wc -l`);
      const before = yield* links;
      const id = yield* create(
        serverSpec("sleep 0.3", { network: { mode: "bridge", network: RED.name } }),
      );
      yield* engine.startContainer(id);
      yield* engine.waitContainer(id);
      yield* yields(
        eventually(links, (now) => now === before),
        before,
      );
      yield* yields(sh(`${CTR} tasks ls | grep -c ${id} || true`), "1");
    }),
  );
});
