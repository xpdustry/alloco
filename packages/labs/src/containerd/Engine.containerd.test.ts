/**
 * The containerd engine against a real containerd, runc and kernel, as root:
 * `bun run test:containerd`. Its storage must have project quotas, on ext4 or XFS.
 */
import { Ids, Ownership } from "@alloco/contract";
import { Containers, Tasks } from "@alloco/runtime/engine/containerd/ContainerdMessages.ts";
import * as Records from "@alloco/runtime/engine/containerd/ContainerExtensionCodecs.ts";
import * as Grpc from "@alloco/runtime/engine/containerd/Grpc.ts";
import * as TestRegistry from "@alloco/runtime/engine/containerd/TestRegistry.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import * as TestTar from "@alloco/runtime/engine/TestTar.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as WorkerRunner from "@alloco/runtime/worker/WorkerRunner.ts";
import * as UnitExec from "@alloco/server/units/UnitExec.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";

import {
  ALPINE,
  create,
  eventually,
  exec,
  Live,
  MiB,
  refuses,
  ROOT,
  run,
  serverSpec,
  sh,
  started,
  STATE,
  stateOf,
  textOn,
  until,
  VOLUMES,
  withFaults,
  yields,
} from "./EngineLab.ts";

const AUTH = {
  username: TestRegistry.CREDENTIALS.username,
  password: Redacted.make(TestRegistry.CREDENTIALS.password),
  serveraddress: "",
};

const PASSWD = "root:x:0:0::/:/bin/sh\napp:x:1234:2345::/:/bin/sh\n";

/** A directory a container mounts, gone with the scope: its project's quota counts what is left. */
const volume = Effect.fnUntraced(function* (name: string, owner: number) {
  const dir = `${VOLUMES}/${name}`;
  yield* Effect.acquireRelease(sh(`mkdir -p ${dir} && chown ${owner}:${owner} ${dir}`), () =>
    sh(`rm -rf ${dir}; rmdir ${VOLUMES} 2>/dev/null || true`),
  );
  return dir;
});

/** How many projects on containerd's storage have a hard limit of `bytes`. */
const limitedTo = (bytes: number) =>
  sh(
    `repquota -P -n "$(findmnt -n -o SOURCE --target /var/lib/containerd | sed 's/\\[.*//')" | awk '$5 == ${bytes / 1024}' | wc -l`,
  );

/** Leaves a container as a crash right after its start does. */
const forgetStart = Effect.fnUntraced(function* (id: ContainerId) {
  const { call } = yield* Grpc.connect(Grpc.DEFAULT_SOCKET);
  const ask = { operation: "forget a start" };
  const { container } = yield* call(Containers.Get, { id }, ask);
  const extensions = Record.remove(container?.extensions ?? {}, Records.STARTED);
  yield* call(
    Containers.Update,
    { container: { id, extensions }, update_mask: { paths: ["extensions"] } },
    ask,
  );
}, Effect.scoped);

layer(Live, { excludeTestServices: true, timeout: "3 minutes" })("containerd engine", (it) => {
  it.effect("pulls from registries that ask for a password or a token", () =>
    Effect.gen(function* () {
      const engine = yield* Engine;
      const registry = yield* TestRegistry.make;
      const { layer: blob, diffId } = registry.layer(
        TestTar.archive(
          TestTar.entry({ name: "etc/", type: "directory" }),
          TestTar.entry({ name: "etc/passwd", content: PASSWD }),
        ),
      );
      const image = { layers: [blob], diffIds: [diffId], config: { User: "app" } };
      yield* Effect.forEach(
        ["basic", "bearer"] as const,
        Effect.fnUntraced(function* (access) {
          const { ref, index } = yield* registry.publish(access, "private", image);
          const refused = yield* Effect.flip(engine.resolveImage(ref));
          assert.include(refused, { _tag: "EngineError", status: 401 }, access);
          yield* Effect.flip(engine.pullImage(ref));
          yield* yields(engine.resolveImage(ref, AUTH), index);
          const pulled = yield* engine.pullImage(ref, AUTH);
          assert.strictEqual(pulled.id, index);
          yield* engine.removeImage(ref);
          yield* refuses(engine.inspectImage(ref), "EngineNotFound");
        }),
        { concurrency: 1 },
      );
    }),
  );

  it.effect("applies new limits to a running container, and leaves nothing of it on the host", () =>
    Effect.gen(function* () {
      const engine = yield* Engine;
      const id = yield* create(serverSpec("sleep 60"));
      yield* started(id);
      yield* engine.updateContainer(id, { cpuMillis: 500, memoryBytes: 128 * MiB, pidsLimit: 99 });
      const cgroup = `/sys/fs/cgroup/alloco/${id}`;
      yield* yields(
        sh(
          `cat ${cgroup}/memory.max ${cgroup}/memory.swap.max ${cgroup}/cpu.max ${cgroup}/pids.max`,
        ),
        `${128 * MiB}\n0\n50000 100000\n99`,
      );
      yield* yields(
        Effect.map(engine.inspectContainer(id), (found) => found.hostConfig.memory),
        128 * MiB,
      );
      const usage = yield* engine.stats(id);
      assert.isAbove(usage.memoryBytes, 0);
      assert.isAbove(usage.pids, 0);
      const unrunnable = [
        { cmd: ["no-such-program"] },
        { cmd: ["/no/such/program"] },
        { cmd: ["/etc/passwd"] },
        { cmd: ["/etc"] },
        { cmd: ["true"], workingDir: "/etc/passwd" },
      ];
      yield* Effect.forEach(
        unrunnable,
        (command) => refuses(Effect.scoped(engine.exec(id, command)), "EngineBadRequest"),
        { concurrency: 1, discard: true },
      );
      yield* engine.pauseContainer(id);
      yield* refuses(Effect.scoped(engine.exec(id, { cmd: ["true"] })), "EngineConflict");
      yield* engine.removeContainer(id, { force: true });
      yield* yields(sh(`ls -d ${cgroup} ${STATE}/io/${id} 2>/dev/null || true`), "");
    }),
  );

  it.effect("streams byte for byte, and never holds up a container nobody reads", () =>
    Effect.gen(function* () {
      const engine = yield* Engine;
      const id = yield* create(
        serverSpec("head -c 5242880 | sha256sum; head -c 67108864 /dev/zero", { console: true }),
      );
      const session = yield* engine.attach(id);
      yield* engine.startContainer(id);
      const sizes = yield* Effect.forkScoped(
        session.output.pipe(
          Stream.runFold(
            () => ({ head: "", bytes: 0 }),
            (seen, { chunk }) => ({
              head:
                seen.head.length > 200
                  ? seen.head
                  : seen.head + new TextDecoder().decode(chunk.subarray(0, 200)),
              bytes: seen.bytes + chunk.length,
            }),
          ),
        ),
      );
      const sent = new Uint8Array(5 * MiB).fill(97);
      yield* session.write(sent);
      const { head, bytes } = yield* Fiber.join(sizes);
      assert.include(head, new Bun.CryptoHasher("sha256").update(sent).digest("hex"));
      assert.strictEqual(bytes, 64 * MiB + 68);
      yield* yields(engine.waitContainer(id), { exitCode: 0 });

      const unread = yield* create(serverSpec("head -c 4194304 /dev/zero"));
      yield* engine.startContainer(unread);
      yield* yields(engine.waitContainer(unread), { exitCode: 0 });
    }),
  );

  it.effect("kills a marked command and what it started, leaving the container running", () =>
    Effect.gen(function* () {
      const engine = yield* Engine;
      const id = yield* create(serverSpec("sleep 60"));
      yield* engine.startContainer(id);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const session = yield* engine.exec(id, {
            cmd: ["sh", "-c", "sleep 300 & sleep 300"],
            env: [`${UnitExec.MARKER}=lab-marker`],
          });
          yield* eventually(session.inspect, ({ pid }) => pid !== null);
          const killer = yield* engine.exec(id, { cmd: UnitExec.killCommand("lab-marker") });
          yield* Stream.runDrain(killer.output);
          yield* Stream.runDrain(session.output).pipe(Effect.timeout("10 seconds"));
          yield* eventually(session.inspect, ({ running }) => !running);
        }),
      );
      yield* eventually(exec(id, "pgrep sleep | wc -l"), ({ stdout }) => stdout === "1");
    }),
  );

  it.effect("writes to volumes as the same owner on the host, without a chown", () =>
    Effect.gen(function* () {
      const host = yield* Host;
      const dir = yield* volume("owned", 1000);
      yield* sh(`echo before > ${dir}/before && chown 1000:1000 ${dir}/before`);
      yield* host.setVolumeQuota(dir, { projectId: 9_001, bytesCap: 8 * MiB, inodesCap: 100 });
      const ended = yield* run(
        serverSpec(
          "stat -c %u:%g /data/before; echo new > /data/new; stat -c %u:%g /data/new; echo x > /managed && echo wrote; dd if=/dev/zero of=/data/big bs=1M count=16 2>&1 | grep -i 'quota\\|space'; cat /managed",
          {
            mounts: [
              { type: "folder", source: dir, target: "/data" },
              { type: "file", source: `${dir}/before`, target: "/managed" },
            ],
          },
        ),
      );
      assert.match(ended.stdout, /^1000:1000\n1000:1000\n.*(?:quota|space).*\nbefore$/isu);
      yield* yields(sh(`stat -c %u:%g ${dir}/new ${dir}/before`), "1000:1000\n1000:1000");
    }),
  );

  it.effect("lets a container write to its own root filesystem, up to a hard limit", () =>
    Effect.gen(function* () {
      const engine = yield* Engine;
      const rootfsBytes = 16 * MiB;
      const id = yield* create(
        serverSpec(
          `echo edited >> /etc/passwd && tail -n1 /etc/passwd
rm /etc/motd && [ ! -e /etc/motd ] && echo deleted
mv /etc/issue /etc/moved && cat /etc/moved | head -c 7; echo
mkdir /srv/a && mv /srv/a /srv/b && echo renamed
mv /usr/share/apk /usr/share/apk2 && echo moved-dir
dd if=/dev/zero of=/big bs=1M count=64 2>&1 | grep -io 'quota exceeded\\|no space left'
rm /big; echo after > /small && cat /small`,
          { user: ROOT, rootfsBytes },
        ),
      );
      const { output } = yield* started(id);
      yield* engine.waitContainer(id);
      const chunks = yield* Fiber.join(output);
      const text = textOn(chunks, "stdout");
      assert.match(
        text,
        /^edited\ndeleted\nWelcome\nrenamed\nmoved-dir\n(?:quota exceeded|no space left)\nafter$/iu,
        textOn(chunks, "stderr"),
      );
      yield* yields(limitedTo(rootfsBytes), "1");
      yield* engine.removeContainer(id);
      yield* yields(limitedTo(rootfsBytes), "0");
    }),
  );

  const starts = ["refused", "interrupted", "offline during Delete"] as const;
  it.effect.each(starts)(
    "releases a dual-stack server's address and port when its start is %s",
    (fault) =>
      withFaults(
        Effect.fnUntraced(function* (faults) {
          const engine = yield* Engine;
          const host = yield* Host;
          const bridge = yield* Effect.acquireRelease(
            engine.createNetwork({
              name: "lab-dual-start",
              kind: "project-network",
              subnet: "10.88.6.0/24",
              ipv6: { subnet: "fd0a:88:6::/64" },
            }),
            (id) => Effect.orDie(engine.removeNetwork(id)),
          );
          const port = 28081;
          const listening = Effect.map(host.portsInUse, ({ tcp }) => tcp.has(port));
          const make = () =>
            create(
              serverSpec("sleep 60", {
                network: { mode: "bridge", network: bridge, ipv4Address: "10.88.6.10" },
                ports: ["0.0.0.0", "::"].map((hostIp) => ({
                  hostIp,
                  hostPort: port,
                  containerPort: 8080,
                  protocol: "tcp" as const,
                })),
              }),
            );
          const id = yield* make();
          if (fault === "offline during Delete") {
            const reached = yield* Deferred.make<void>();
            faults.set(Tasks.Start.path, "refused");
            faults.set(Tasks.Delete.path, { sent: reached });
            const starting = yield* Effect.forkChild(engine.startContainer(id));
            yield* Deferred.await(reached);
            yield* Effect.gen(function* () {
              yield* sh("systemctl stop containerd");
              yield* refuses(engine.ping, "EngineOffline");
              yield* Fiber.interrupt(starting);
              yield* yields(listening, true);
            }).pipe(Effect.ensuring(sh("systemctl start containerd buildkitd")));
            faults.clear();
            yield* eventually(engine.ping, () => true);
            yield* eventually(
              engine.inspectNetwork(bridge),
              ({ containers }) => !containers.includes(id),
            );
            yield* eventually(listening, (held) => !held);
          } else if (fault === "interrupted") {
            faults.set(Tasks.Create.path, "answer lost");
            yield* refuses(engine.startContainer(id), "EngineError");
            faults.clear();
            const entered = yield* Deferred.make<void>();
            faults.set(Tasks.Start.path, entered);
            const starting = yield* Effect.forkChild(engine.startContainer(id));
            yield* Deferred.await(entered);
            yield* yields(listening, true);
            yield* Fiber.interrupt(starting);
          } else {
            faults.set(Tasks.Start.path, "refused");
            yield* refuses(engine.startContainer(id), "EngineError");
          }
          yield* yields(listening, false);
          yield* yields(sh(`ctr -n alloco tasks ls -q | grep ${id} || true`), "");
          faults.clear();
          assert.isEmpty((yield* engine.inspectNetwork(bridge)).containers);
          yield* engine.startContainer(id);
          yield* yields(listening, true);
          yield* engine.stopContainer(id, { timeoutSeconds: 0 });
          const other = yield* make();
          yield* engine.startContainer(other);
          yield* yields(listening, true);
        }),
      ),
  );

  it.effect(
    "finishes a created task on the same PID with its pipes and bridge after a restart",
    () =>
      Effect.gen(function* () {
        const network = {
          name: "lab-created",
          kind: "project-network",
          subnet: "10.88.5.0/24",
        } as const;
        const { id, bridge, pid } = yield* Effect.scoped(
          withFaults(
            Effect.fnUntraced(function* (faults) {
              const engine = yield* Engine;
              yield* engine.pullImage(ALPINE);
              const bridge = yield* engine.createNetwork(network);
              const id = yield* engine.createContainer(
                serverSpec('echo ready; while read -r line; do echo "got $line"; done; sleep 60', {
                  console: true,
                  network: { mode: "bridge", network: network.name, ipv4Address: "10.88.5.10" },
                }),
              );
              faults.set(Tasks.Create.path, "answer lost");
              yield* refuses(engine.startContainer(id), "EngineError");
              const pid = yield* sh(
                `ctr -n alloco tasks ls | awk '$1 == "${id}" && $3 == "CREATED" {print $2}'`,
              );
              assert.isNotEmpty(pid);
              return { id, bridge, pid };
            }),
          ),
        );
        yield* withFaults(
          Effect.fnUntraced(function* () {
            const engine = yield* Engine;
            yield* Effect.addFinalizer(() =>
              Effect.orDie(
                Effect.andThen(
                  engine.removeContainer(id, { force: true }),
                  engine.removeNetwork(bridge),
                ),
              ),
            );
            const session = yield* engine.attach(id);
            yield* engine.startContainer(id);
            assert.strictEqual(String((yield* stateOf(id)).pid), pid);
            yield* session.write(new TextEncoder().encode("again\n"));
            const said = yield* until(session.output, "got again");
            assert.include(
              Option.getOrElse(said, () => ""),
              "ready",
            );
            assert.include(
              Option.getOrElse(said, () => ""),
              "got again",
            );
            const net = yield* exec(id, "ip -4 addr; cat /etc/hosts");
            assert.include(net.stdout, "10.88.5.10/24");
            assert.include(net.stdout, "10.88.5.10\t");
          }, Effect.scoped),
        );
      }),
  );

  it.effect("only the runner may finish a worker whose create reply was lost", () =>
    withFaults(
      Effect.fnUntraced(function* (faults) {
        const engine = yield* Engine;
        const runner = yield* WorkerRunner.WorkerRunner.pipe(Effect.provide(WorkerRunner.layer));
        yield* engine.pullImage(ALPINE);
        const dir = yield* volume("created-worker", 1000);
        const id = yield* Effect.acquireRelease(
          runner.create({
            operationId: yield* Ids.make("op"),
            stepIdx: 0,
            image: ALPINE,
            kind: "file-helper",
            command: ["sh", "-ec", "echo once >> /v/effects"],
            user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
            mounts: [{ type: "folder", source: dir, target: "/v" }],
          }),
          (id) => Effect.orDie(runner.remove(id)),
        );
        faults.set(Tasks.Create.path, "answer lost");
        yield* refuses(runner.start(id), "EngineError");
        faults.clear();
        yield* refuses(engine.startContainer(id), "EngineConflict");
        yield* runner.start(id);
        yield* engine.waitContainer(id);
        yield* yields(sh(`cat ${dir}/effects`), "once");
      }),
    ),
  );

  it.effect("adopts a container whose start was not recorded, and shares its pipes at once", () =>
    Effect.gen(function* () {
      const id = yield* Effect.scoped(
        withFaults(() =>
          Effect.gen(function* () {
            const engine = yield* Engine;
            yield* engine.pullImage(ALPINE);
            const made = yield* engine.createContainer(
              serverSpec('while read -r n; do seq "$n"; echo end; done', { console: true }),
            );
            yield* engine.startContainer(made);
            return made;
          }),
        ),
      );
      yield* forgetStart(id);
      const startedAt = yield* withFaults(
        Effect.fnUntraced(function* () {
          const engine = yield* Engine;
          const session = yield* engine.attach(id);
          yield* session.write(new TextEncoder().encode("5000\n"));
          const said = yield* until(session.output, "end");
          const lines = Arr.join(
            Arr.makeBy(5000, (n) => String(n + 1)),
            "\n",
          );
          assert.include(Option.getOrElse(said, () => "").replaceAll("\r", ""), lines);
          const first = yield* stateOf(id);
          const second = yield* stateOf(id);
          assert.isNotNull(first.startedAt);
          assert.strictEqual(second.startedAt, first.startedAt);
          return first.startedAt;
        }, Effect.scoped),
      );
      yield* withFaults(
        Effect.fnUntraced(function* () {
          const engine = yield* Engine;
          const found = yield* stateOf(id);
          assert.strictEqual(found.startedAt, startedAt);
          yield* engine.removeContainer(id, { force: true });
        }),
      );
    }),
  );

  it.effect("keeps containers, streams and waits through a restart of containerd", () =>
    Effect.gen(function* () {
      const engine = yield* Engine;
      const id = yield* create(
        serverSpec('while read -r line && [ "$line" != end ]; do echo got:$line; done; exit 9', {
          console: true,
        }),
      );
      const waiting = yield* Effect.scoped(
        Effect.gen(function* () {
          const session = yield* engine.attach(id);
          yield* engine.startContainer(id);
          yield* session.write(new TextEncoder().encode("one\n"));
          yield* until(session.output, "got:one");
          const fiber = yield* Effect.forkDetach(engine.waitContainer(id));
          const events = yield* engine.events();
          const dropped = yield* Effect.forkScoped(Effect.exit(Stream.runDrain(events)), {
            startImmediately: true,
          });
          const { pid } = yield* stateOf(id);
          yield* sh("systemctl restart containerd");
          yield* yields(
            Effect.map(Fiber.join(dropped), (found) => found._tag),
            "Failure",
          );
          const after = yield* eventually(stateOf(id), () => true);
          assert.include(after, { status: "running", pid });
          yield* session.write(new TextEncoder().encode("two\n"));
          yield* until(session.output, "got:two");
          return fiber;
        }),
      );
      const session = yield* engine.attach(id);
      yield* session.write(new TextEncoder().encode("three\n"));
      yield* until(session.output, "got:three");
      const events = yield* engine.events({ event: ["die"] });
      const died = yield* Effect.forkScoped(Stream.runHead(events), { startImmediately: true });
      yield* session.write(new TextEncoder().encode("end\n"));
      yield* yields(Fiber.join(waiting), { exitCode: 9 });
      yield* Fiber.join(died);
    }),
  );
});
