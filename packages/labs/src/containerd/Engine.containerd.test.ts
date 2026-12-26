/**
 * The containerd engine against a real containerd, runc and kernel, as root:
 * `bun run test:containerd`. Its storage must have project quotas, on ext4 or XFS.
 */
import { Ids, Ownership } from "@alloco/contract";
import {
  Containers,
  Leases,
  Snapshots,
  Tasks,
} from "@alloco/runtime/engine/containerd/ContainerdMessages.ts";
import * as Records from "@alloco/runtime/engine/containerd/ContainerExtensionCodecs.ts";
import * as Grpc from "@alloco/runtime/engine/containerd/Grpc.ts";
import * as TestRegistry from "@alloco/runtime/engine/containerd/TestRegistry.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import * as TestTar from "@alloco/runtime/engine/TestTar.ts";
import { preparedMount } from "@alloco/runtime/engine/VolumePresence.ts";
import { NodeArchitecture } from "@alloco/runtime/host/Architecture.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as WorkerRunner from "@alloco/runtime/worker/WorkerRunner.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  ALPINE,
  create,
  eventually,
  exec,
  FAULTY,
  Live,
  MiB,
  OPTIONS,
  REDIS,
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
const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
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

const probedImage = Effect.fnUntraced(function* (name: string, command: string | null) {
  const engine = yield* Engine;
  const architecture = yield* NodeArchitecture;
  const registry = yield* TestRegistry.make;
  const stored = yield* engine.resolveImage(ALPINE);
  const { layers, diffIds } = yield* TestRegistry.storedImage(stored, architecture);
  const { ref } = yield* registry.publish("anonymous", name, {
    layers,
    diffIds,
    config: TestRegistry.probedBy(command),
  });
  yield* engine.pullImage(ref);
  return ref;
});

const stateFields = (id: ContainerId) =>
  Effect.map(stateOf(id), ({ status, running, startedAt }) => ({
    status,
    running,
    isDated: startedAt !== null,
  }));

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
  it.effect("answers a ping", () =>
    Effect.gen(function* () {
      const engine = yield* Engine;
      yield* engine.ping;
    }),
  );

  it.effect("pulls and unpacks public images", () =>
    Effect.gen(function* () {
      const engine = yield* Engine;
      const alpine = yield* engine.pullImage(ALPINE);
      assert.deepStrictEqual(alpine.cmd, ["/bin/sh"]);
      yield* yields(engine.resolveImage(ALPINE), alpine.id);
      assert.deepStrictEqual(alpine.repoDigests, [`alpine@${alpine.id}`]);
      yield* yields(
        Effect.map(engine.inspectImage(`alpine@${alpine.id}`), (found) => found.id),
        alpine.id,
      );
      yield* yields(
        Effect.map(engine.inspectImage(alpine.id), (found) => found.id),
        alpine.id,
      );
      const redis = yield* engine.pullImage(REDIS);
      assert.isAbove(redis.entrypoint.length, 0);
      const listed = yield* engine.listImages;
      assert.isTrue(
        listed.some(
          ({ id, repoTags, sizeBytes, layers }) =>
            id === alpine.id &&
            repoTags.includes("alpine:3.22") &&
            sizeBytes > MiB &&
            layers.length > 0,
        ),
      );
      const tags = yield* engine.listImageTags("alpine");
      assert.include(tags, "alpine:3.22");
      yield* yields(sh(`grep -c ${VOLUMES} /proc/mounts || true`), "0");
      yield* yields(sh(`grep -c ${STATE}/v /proc/mounts || true`), "0");
    }),
  );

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

  it.effect("runs a container to its exit, hardened and in its own user namespace", () =>
    Effect.gen(function* () {
      const ended = yield* run(
        serverSpec(
          `id -u; hostname; cat /proc/self/attr/current; grep -E 'CapBnd|CapEff|NoNewPrivs|Seccomp:' /proc/self/status
cat /proc/self/uid_map; echo "oom $(cat /proc/1/oom_score_adj) $(cat /proc/self/oom_score_adj)"; tr '\\0' ' ' < /proc/1/cmdline; echo; mount -t tmpfs none /mnt 2>&1; cat /proc/interrupts | wc -c; echo oops >&2; exit 7`,
          { env: { GREETING: "hi" } },
        ),
      );
      assert.strictEqual(ended.exitCode, 7);
      assert.strictEqual(ended.stderr, "oops");
      assert.include(ended.stdout, "1000\n");
      assert.match(ended.stdout, /^alloco-default(?:\/\/&unconfined)? \(enforce\)$/mu);
      assert.match(ended.stdout, /CapEff:\s+0+\n/u);
      assert.match(ended.stdout, /CapBnd:\s+0+\n/u);
      assert.match(ended.stdout, /NoNewPrivs:\s+1/u);
      assert.include(ended.stdout, "oom 0 0\n");
      assert.match(ended.stdout, /Seccomp:\s+2/u);
      assert.match(ended.stdout, /\n\s+0\s+\d{10}\s+65536\n/u);
      assert.include(ended.stdout, "/dev/init -- sh -c");
      assert.match(ended.stdout, /(?:permission denied|Operation not permitted)/iu);
    }),
  );

  it.effect("inspects, lists, limits, pauses, signals and removes", () =>
    Effect.gen(function* () {
      const engine = yield* Engine;
      const spec = serverSpec(`trap 'exit 42' USR1; echo ready; while :; do sleep 0.05; done`, {
        labels: { "alloco.unit": "unit_lab" },
      });
      const id = yield* create(spec);
      yield* yields(
        Effect.map(stateOf(id), (found) => found.status),
        "created",
      );
      yield* refuses(engine.createContainer(spec), "EngineConflict");
      const { session, output } = yield* started(id);
      const live = yield* engine.inspectContainer(id);
      assert.include(live.state, { status: "running", running: true, exitCode: 0 });
      assert.isAbove(live.state.pid, 0);
      assert.strictEqual(live.hostConfig.memory, 256 * MiB);
      yield* engine.startContainer(id);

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

      yield* engine.pauseContainer(id);
      yield* yields(
        Effect.map(stateOf(id), (found) => found.status),
        "paused",
      );
      yield* refuses(Effect.scoped(engine.exec(id, { cmd: ["true"] })), "EngineConflict");
      yield* engine.unpauseContainer(id);
      const listed = yield* engine.listContainers({ "alloco.unit": "unit_lab" });
      assert.deepStrictEqual(
        Arr.map(listed, (each) => [each.id, each.name, each.state]),
        [[id, spec.name, "running"]],
      );
      yield* refuses(engine.removeContainer(id), "EngineConflict");

      const waiting = yield* Effect.forkScoped(engine.waitContainer(id));
      yield* engine.killContainer(id, "SIGUSR1");
      yield* yields(Fiber.join(waiting), { exitCode: 42 });
      yield* Fiber.join(output);
      yield* session.write(new Uint8Array());
      const ended = yield* engine.inspectContainer(id);
      assert.include(ended.state, { status: "exited", running: false, exitCode: 42 });
      assert.isNotNull(ended.state.finishedAt);
      yield* yields(engine.waitContainer(id), { exitCode: 42 });
      yield* refuses(engine.killContainer(id), "EngineConflict");

      yield* engine.removeContainer(id);
      yield* refuses(engine.inspectContainer(id), "EngineNotFound");
      yield* yields(sh(`ls -d ${cgroup} ${STATE}/io/${id} 2>/dev/null || true`), "");
    }),
  );

  it.effect("tells log shippers where a container's log is and whose it is, while it exists", () =>
    Effect.gen(function* () {
      const engine = yield* Engine;
      const labels = {
        "alloco.organisation.name": "xpdustry",
        "alloco.project.name": "mail",
        "alloco.unit": "unt_lab",
        "alloco.unit.name": "stalwart",
        "alloco.spec": "private",
      };
      const target = (id: ContainerId) => `${OPTIONS.engineDir}/log-targets/${id}.json`;
      const streamed = yield* create(serverSpec("true"));
      yield* yields(sh(`ls ${target(streamed)} 2>/dev/null || true`), "");

      const id = yield* create(serverSpec("echo hello", { streamsOutput: false, labels }));
      yield* engine.startContainer(id);
      yield* engine.waitContainer(id);
      const found = yield* Effect.flatMap(sh(`jq -c '.[0].labels' ${target(id)}`), decodeJson);
      assert.deepStrictEqual(found, {
        __path__: `${OPTIONS.engineDir}/logs/${id}/*.log`,
        service_name: "xpdustry/mail/stalwart",
        kind: "server",
        organisation: "xpdustry",
        project: "mail",
        server: "stalwart",
        server_id: "unt_lab",
      });
      const logged = yield* eventually(
        sh(`cat $(jq -r '.[0].labels.__path__' ${target(id)})`),
        (text) => text !== "",
      );
      assert.match(logged, /^\S+Z stdout F hello$/u);

      yield* engine.removeContainer(id);
      yield* yields(sh(`ls ${target(id)} 2>/dev/null || true`), "");
    }),
  );

  it.effect("stops with the stop signal, then kills what ignores it", () =>
    Effect.gen(function* () {
      const engine = yield* Engine;
      const polite = yield* create(
        serverSpec(`trap 'exit 3' INT; echo ready; while :; do sleep 0.05; done`, {
          stopSignal: "SIGINT",
        }),
      );
      const { output } = yield* started(polite);
      yield* eventually(engine.stats(polite), ({ pids }) => pids >= 3);
      yield* engine.stopContainer(polite);
      yield* yields(
        Effect.map(stateOf(polite), (found) => found.exitCode),
        3,
      );
      yield* Fiber.join(output);

      const stubborn = yield* create(serverSpec(`trap '' TERM; while :; do sleep 0.05; done`));
      yield* engine.startContainer(stubborn);
      yield* eventually(engine.stats(stubborn), ({ pids }) => pids >= 3);
      yield* engine.stopContainer(stubborn, { timeoutSeconds: 1 });
      yield* yields(
        Effect.map(stateOf(stubborn), (found) => found.exitCode),
        137,
      );
      yield* engine.stopContainer(stubborn);

      const again = yield* started(stubborn);
      yield* engine.stopContainer(stubborn, { timeoutSeconds: 0 });
      const second = yield* Fiber.join(again.output);
      assert.strictEqual(textOn(second, "stdout"), "");
    }),
  );

  it.effect("runs commands as the container's user", () =>
    Effect.gen(function* () {
      const engine = yield* Engine;
      const id = yield* create(serverSpec("sleep 60", { env: { KEPT: "yes" } }));
      yield* engine.startContainer(id);
      yield* yields(exec(id, "id -u; echo $KEPT; echo no >&2; exit 5"), {
        exitCode: 5,
        stdout: "1000\nyes",
        stderr: "no",
      });
      const missing = yield* Effect.flip(Effect.scoped(engine.exec(id, { cmd: ["/nope"] })));
      assert.include(missing.message, "/nope");
      yield* Effect.scoped(
        engine.exec(id, { cmd: ["sh", "-c", "head -c 4194304 /dev/zero; echo done > /tmp/done"] }),
      );
      yield* exec(id, "while [ ! -s /tmp/done ]; do sleep 0.05; done").pipe(
        Effect.timeout("10 seconds"),
      );
      yield* eventually(sh(`ls ${STATE}/io/${id}`), (files) => files === "stderr\nstdin\nstdout");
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

  it.effect("runs an app that writes beside its volume, ignoring the image's VOLUME", () =>
    Effect.gen(function* () {
      const engine = yield* Engine;
      const architecture = yield* NodeArchitecture;
      const registry = yield* TestRegistry.make;
      const stored = yield* engine.resolveImage(REDIS);
      const { layers, diffIds } = yield* TestRegistry.storedImage(stored, architecture);
      const { ref } = yield* registry.publish("anonymous", "declares-volume", {
        layers,
        diffIds,
        config: { Volumes: { "/data": {} }, WorkingDir: "/data" },
      });
      yield* yields(
        Effect.map(engine.pullImage(ref), (found) => found.volumes),
        ["/data"],
      );
      yield* volume("uploads", 999);
      const web = { uid: Ownership.containerUid(999), gid: Ownership.containerGid(999) };
      const id = yield* create(
        serverSpec(
          "grep -c ' /data ' /proc/mounts; echo core > /data/index.php && echo upload > /data/uploads/pic && ls /data; stat -c %u /data",
          {
            image: ref,
            user: web,
            mounts: [{ type: "folder", source: `${VOLUMES}/uploads`, target: "/data/uploads" }],
          },
        ),
      );
      const { output } = yield* started(id);
      yield* yields(
        Effect.map(engine.waitContainer(id), (found) => found.exitCode),
        0,
      );
      const chunks = yield* Fiber.join(output);
      assert.strictEqual(
        textOn(chunks, "stdout"),
        "0\nindex.php\nuploads\n999",
        textOn(chunks, "stderr"),
      );
      yield* yields(sh(`cat ${VOLUMES}/uploads/pic; ls ${VOLUMES}/uploads`), "upload\npic");
      const sealed = yield* run(
        serverSpec("echo x > /home/x || echo sealed", { user: web, readOnlyRootfs: true }),
      );
      assert.include(sealed.stderr, "Read-only file system");
    }),
  );

  it.effect("reports an OOM kill", () =>
    Effect.gen(function* () {
      const engine = yield* Engine;
      const events = yield* engine.events({ type: ["container"] });
      const seen = yield* events.pipe(
        Stream.takeUntil((event) => event.action === "destroy"),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),
      );
      const id = yield* create(
        serverSpec("exec tail /dev/zero", {
          labels: { "alloco.unit": "unit_oom" },
          resources: { cpuMillis: 1000, memoryBytes: 32 * MiB },
        }),
      );
      yield* engine.startContainer(id);
      yield* yields(engine.waitContainer(id), { exitCode: 137 });
      const state = yield* stateOf(id);
      assert.include(state, { oomKilled: true, exitCode: 137 });
      yield* engine.removeContainer(id);
      const all = yield* Fiber.join(seen);
      const actions = Arr.map(all, ({ action }) => action);
      assert.includeMembers(actions, ["create", "start", "oom", "die", "destroy"]);
      const die = all.find(({ action }) => action === "die");
      assert.include(die?.attributes, { exitCode: "137", "alloco.unit": "unit_oom" });
    }),
  );

  it.effect("checks an image's health", () =>
    Effect.gen(function* () {
      const engine = yield* Engine;
      const ref = yield* probedImage("healthy", "test -e /tmp/ok");
      const events = yield* engine.events();
      const changes = yield* events.pipe(
        Stream.filter(({ action }) => action.startsWith("health_status")),
        Stream.map(({ action }) => action),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),
      );
      const id = yield* create(serverSpec("sleep 1.5; touch /tmp/ok; sleep 60", { image: ref }));
      yield* engine.startContainer(id);
      yield* yields(
        Effect.map(stateOf(id), (found) => found.health),
        "starting",
      );
      yield* yields(Fiber.join(changes), ["health_status: unhealthy", "health_status: healthy"]);
      yield* yields(
        Effect.map(stateOf(id), (found) => found.health),
        "healthy",
      );
    }),
  );

  it.effect("keeps a root filesystem's limit when its removal fails", () =>
    withFaults(
      Effect.fnUntraced(function* (faults) {
        const engine = yield* Engine;
        const id = yield* create(
          serverSpec(
            "dd if=/dev/zero of=/big bs=1M count=64 2>&1 | grep -io 'quota exceeded\\|no space left'; rm /big",
            { user: ROOT, rootfsBytes: 16 * MiB },
          ),
        );
        faults.set(Snapshots.Remove.path, "refused");
        yield* refuses(engine.removeContainer(id), "EngineError");
        const { output } = yield* started(id);
        yield* engine.waitContainer(id);
        const chunks = yield* Fiber.join(output);
        assert.match(textOn(chunks, "stdout"), /^(?:quota exceeded|no space left)$/iu);
        yield* yields(limitedTo(16 * MiB), "1");
        faults.clear();
        yield* engine.removeContainer(id);
        yield* yields(limitedTo(16 * MiB), "0");
      }),
    ),
  );

  const starts = [
    "refused",
    "interrupted",
    "unrecorded",
    "offline before Start",
    "offline during Delete",
  ] as const;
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
          const image = fault === "unrecorded" ? yield* probedImage("unrecorded", "true") : ALPINE;
          const make = () =>
            create(
              serverSpec("sleep 60", {
                image,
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
          if (fault === "unrecorded") {
            const events = yield* engine.events();
            const health = yield* events.pipe(
              Stream.filter(
                (event) => event.id === id && event.action === "health_status: healthy",
              ),
              Stream.runHead,
              Effect.forkScoped({ startImmediately: true }),
            );
            faults.set(Containers.Update.path, "refused");
            yield* refuses(engine.startContainer(id), "EngineError");
            const healthy = yield* Fiber.join(health).pipe(Effect.timeout("10 seconds"));
            assert.isTrue(Option.isSome(healthy));
            yield* engine.killContainer(id);
            yield* eventually(listening, (held) => !held);
          } else {
            if (fault === "offline before Start" || fault === "offline during Delete") {
              const reached = yield* Deferred.make<void>();
              if (fault === "offline before Start") faults.set(Tasks.Start.path, reached);
              else {
                faults.set(Tasks.Start.path, "refused");
                faults.set(Tasks.Delete.path, { sent: reached });
              }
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
          }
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

  it.effect("does not finish a created task that has the directory below its volume's disk", () =>
    withFaults(
      Effect.fnUntraced(function* (faults) {
        const engine = yield* Engine;
        const host = yield* Host;
        const dir = yield* volume("created-below", 1000);
        const volumeId = yield* Ids.make("vol");
        const engineVolume = `lab-${volumeId}`;
        yield* Effect.addFinalizer(() => sh(`umount -l ${dir} || true`));
        const accepted = {
          name: engineVolume,
          kind: "volume",
          labels: { [Label.volume]: volumeId },
          device: dir,
        } as const;
        yield* Effect.acquireRelease(engine.createVolume(accepted), () =>
          Effect.orDie(engine.removeVolume(engineVolume)),
        );
        const mounted = yield* preparedMount(engine, {
          volumeId,
          target: "/data",
          readOnly: false,
          preparation: { engineVolume, handOver: true, permissions: "skipped" },
        });
        const id = yield* create(serverSpec("cat /data/world; sleep 60", { mounts: [mounted] }));
        faults.set(Tasks.Create.path, "answer lost");
        yield* refuses(engine.startContainer(id), "EngineError");
        faults.clear();
        yield* sh(`mount -t tmpfs lab ${dir} && echo disk > ${dir}/world`);
        const root = yield* Effect.map(host.lookAtRoot(dir), Option.getOrNull);
        yield* engine.createVolume({ ...accepted, root });
        yield* refuses(engine.startContainer(id), "EngineConflict");
        yield* engine.startContainer(id);
        const seen = yield* exec(id, "cat /data/world");
        assert.strictEqual(seen.stdout, "disk");
      }, Effect.scoped),
    ),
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

  it.effect("adopts an unrecorded start and replaces its hanging health check", () =>
    Effect.gen(function* () {
      const id = yield* Effect.scoped(
        withFaults(
          Effect.fnUntraced(function* (faults) {
            const engine = yield* Engine;
            const ref = yield* probedImage("adopted", "true");
            const id = yield* engine.createContainer(serverSpec("sleep 60", { image: ref }));
            faults.set(Tasks.Exec.path, "refused");
            yield* engine.startContainer(id);
            return id;
          }),
        ),
      );
      yield* forgetStart(id);
      yield* yields(
        sh(`ctr -n alloco tasks exec -d --exec-id alloco-health ${id} sleep 60 && echo running`),
        "running",
      );
      yield* withFaults(
        Effect.fnUntraced(function* () {
          const engine = yield* Engine;
          yield* Effect.addFinalizer(() =>
            Effect.orDie(engine.removeContainer(id, { force: true })),
          );
          yield* yields(stateFields(id), { status: "running", running: true, isDated: true });
          yield* eventually(stateOf(id), ({ health }) => health === "healthy");
        }, Effect.scoped),
      );
    }),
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

  it.effect("never takes a failed wait for an exit", () =>
    withFaults(
      Effect.fnUntraced(function* (faults) {
        const engine = yield* Engine;
        const id = yield* create(serverSpec(`trap '' TERM; while :; do sleep 0.05; done`));
        yield* engine.startContainer(id);
        yield* eventually(engine.stats(id), ({ pids }) => pids >= 3);
        faults.set(Tasks.Wait.path, "refused");
        yield* refuses(engine.stopContainer(id), "EngineError");
        yield* refuses(engine.waitContainer(id), "EngineError");
        yield* yields(
          Effect.map(stateOf(id), (found) => found.running),
          true,
        );
        faults.clear();

        const { pid } = yield* stateOf(id);
        const waiting = yield* Effect.forkScoped(engine.waitContainer(id));
        yield* eventually(sh(`ps -o ppid= -p ${pid} | xargs kill -9 && echo killed`), Boolean);
        const { exitCode } = yield* Fiber.join(waiting);
        assert.include([137, 255], exitCode);
      }),
    ),
  );

  it.effect("keeps a container and ends a command when containerd's answers are lost", () =>
    withFaults(
      Effect.fnUntraced(function* (faults) {
        const engine = yield* Engine;
        faults.set(Leases.Delete.path, "refused");
        yield* Effect.addFinalizer(() =>
          sh("ctr -n alloco leases ls -q | grep ^alloco- | xargs -r ctr -n alloco leases rm"),
        );
        const id = yield* create(serverSpec("sleep 60"));
        faults.clear();
        faults.set(Tasks.Start.path, "answer lost");
        yield* engine.startContainer(id);
        yield* yields(stateFields(id), { status: "running", running: true, isDated: true });
        yield* refuses(Effect.scoped(engine.exec(id, { cmd: ["sleep", "4321"] })), "EngineError");
        yield* yields(sh("pgrep -fx 'sleep 4321' || true"), "");
        yield* yields(sh(`ls ${FAULTY.stateDir}/io/${id}`), "stderr\nstdin\nstdout");
      }),
    ),
  );

  it.effect("checks health through a verbose probe and through probes that cannot run", () =>
    withFaults(
      Effect.fnUntraced(function* (faults) {
        const engine = yield* Engine;
        const verbose = "head -c 4194304 /dev/zero; head -c 4194304 /dev/zero >&2";
        const ref = yield* probedImage("verbose", verbose);
        const id = yield* create(serverSpec("sleep 60", { image: ref }));
        yield* engine.startContainer(id);
        yield* eventually(stateOf(id), ({ health }) => health === "healthy");
        faults.set(Tasks.Exec.path, "refused");
        yield* eventually(stateOf(id), ({ health }) => health === "unhealthy");
        faults.clear();
        yield* eventually(stateOf(id), ({ health }) => health === "healthy");
      }),
    ),
  );

  it.effect("reports no health for HEALTHCHECK NONE, and refuses IDs it cannot map", () =>
    Effect.gen(function* () {
      const ref = yield* probedImage("unchecked", null);
      const id = yield* create(serverSpec("sleep 60", { image: ref }));
      yield* yields(
        Effect.map(stateOf(id), (found) => found.health),
        null,
      );
      const user = { uid: Ownership.containerUid(70_000), gid: Ownership.containerGid(0) };
      const refused = yield* Effect.flip(create(serverSpec("true", { user })));
      assert.include(refused.message, "70000");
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
