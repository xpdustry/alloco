import { Ids, Ownership } from "@alloco/contract";
import { containerPath } from "@alloco/runtime/engine/Cgroups.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { WorkerRunner } from "@alloco/runtime/worker/WorkerRunner.ts";
import type { WorkerKind } from "@alloco/runtime/worker/WorkerSpecs.ts";
import { CaddyContainer } from "@alloco/server/domains/CaddyContainer.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Str from "effect/String";

import * as TestNode from "#TestNode.ts";

import * as Lab from "./Lab.ts";

const LIMITS = { cpuMillis: 500, memoryMiB: 128, pidsLimit: 48 };
/** `CAP_NET_BIND_SERVICE` alone, as `/proc/<pid>/status` writes a capability set. */
const NET_BIND_SERVICE_ONLY = "0000000000000400";
const NO_CAPABILITIES = "0000000000000000";
/** `CAP_CHOWN`, `CAP_SETGID` and `CAP_SETUID` (bits 0, 6 and 7). */
const CHOWN_SETUID_SETGID = "00000000000000c1";
const MiB = 1024 * 1024;

/** What a stock image's entrypoint does as root: chown its data, drop to its user, write there. */
const DROP_PROBE = `
const fs = require("node:fs");
fs.chownSync("/data", 1000, 1000);
process.setgroups([]);
process.setgid(1000);
process.setuid(1000);
fs.writeFileSync("/data/owned", "mine");
const shm = fs.statfsSync("/dev/shm");
console.log(process.getuid() + ":" + process.getgid() + " shm=" + shm.blocks * shm.bsize);
`;

const PROFILE = "alloco-default";

/** Whether this kernel confines containers with AppArmor: then alloco's own profile is promised. */
const apparmor = Effect.map(
  Lab.hostRun("cat", ["/sys/module/apparmor/parameters/enabled"]),
  ({ output }) => Str.trim(output) === "Y",
);

const NAMESPACES = ["cgroup", "ipc", "mnt", "net", "pid", "user", "uts"];

/** What every image alloco runs can tell with `sh`, `grep`, `cut` and `mount`: `key=value` a line. */
const PROBE = String.raw`
status() { grep "^$1:" /proc/self/status | tr -s '\t ' ' ' | cut -d' ' -f2; }
echo "ids=$(status Uid):$(status Gid)"
echo "capabilities=$(status CapEff) $(status CapBnd)"
echo "noNewPrivileges=$(status NoNewPrivs)"
echo "seccomp=$(status Seccomp)"
echo "apparmor=$(cat /proc/self/attr/current 2>/dev/null)"
echo "root=$(grep ' / ' /proc/mounts | cut -d' ' -f4 | cut -c1-2)"
echo "interfaces=$(ls /sys/class/net | tr '\n' ' ')"
echo "rootOnHost=$(tr -s ' ' </proc/self/uid_map | sed 's/^ //' | cut -d' ' -f2)"
echo "devices=$(ls /dev | tr '\n' ' ')"
for name in ${NAMESPACES.join(" ")}; do echo "$name=$(readlink /proc/self/ns/$name)"; done
mount -t tmpfs none /mnt 2>/dev/null && echo "mounted=yes"
true
`;

const factsIn = (said: string) =>
  new Map(
    Arr.map(Str.split(said, "\n"), (line) => {
      const at = line.indexOf("=");
      return [line.slice(0, at), Str.trim(line.slice(at + 1))] as const;
    }),
  );

interface Expected {
  readonly user: string;
  readonly capabilities: string;
  readonly root: "ro" | "rw";
  /** The host's namespaces it is in. */
  readonly shared: ReadonlyArray<string>;
}

/** What the container `id` finds of itself is `expected`, and what every kind has in common. */
const isHardened = Effect.fn("isHardened")(function* (
  what: string,
  id: string,
  { capabilities, ...expected }: Expected,
) {
  const insideText = yield* Lab.exec(id, ["sh", "-c", PROBE]);
  const inside = factsIn(insideText);
  const ownText = yield* Lab.host("sh", ["-c", PROBE.replace(/^mount.*$/mu, "")]);
  const own = factsIn(ownText);
  assert.deepStrictEqual<unknown>(
    {
      user: inside.get("ids"),
      capabilities: inside.get("capabilities"),
      noNewPrivileges: inside.get("noNewPrivileges"),
      seccomp: inside.get("seccomp"),
      root: inside.get("root"),
      shared: Arr.filter(NAMESPACES, (name) => inside.get(name) === own.get(name)),
      mounted: inside.get("mounted"),
    },
    {
      ...expected,
      capabilities: `${capabilities} ${capabilities}`,
      noNewPrivileges: "1",
      seccomp: "2",
      mounted: undefined,
    },
    what,
  );
  if (!expected.shared.includes("user")) {
    assert.isAtLeast(Number(inside.get("rootOnHost")), 65_536, `${what}: root is nobody outside`);
  }
  if (yield* apparmor) {
    // Newer kernels name the unconfined profile it was stacked on. The container keeps both limits.
    assert.include(
      [`${PROFILE} (enforce)`, `${PROFILE}//&unconfined (enforce)`],
      inside.get("apparmor"),
      what,
    );
  }
  assert.notMatch(
    inside.get("devices") ?? "",
    /(?:^| )(?:sd|vd|nvme|xvd|loop|dm-|k?mem(?: |$))/u,
    what,
  );
  const { Spec } = yield* Lab.inspect(id);
  const sources = Arr.map(Spec.mounts, ({ source }) => source ?? "");
  assert.isEmpty(
    Arr.filter(sources, (source) => /containerd\.sock|^\/run\/containerd$|^\/$/u.test(source)),
    `${what}: no engine socket mounted`,
  );
  return inside;
});

layer(Lab.platform, { excludeTestServices: true })("Lab: container hardening", (it) => {
  it.effect("hardens servers, contained workers and the gateway on the live kernel", () =>
    Lab.live(() =>
      Effect.gen(function* () {
        const scene = yield* Lab.setUp("/etc/eula.txt");
        const server = yield* Lab.probeServer(scene, { name: "hardened", limits: LIMITS });
        const inside = yield* isHardened("server", server.container, {
          user: "1000:1000",
          capabilities: NO_CAPABILITIES,
          root: "rw",
          shared: [],
        });
        assert.strictEqual(inside.get("interfaces"), "eth0 lo", "the project bridge and loopback");
        const pids = yield* Lab.host("cat", [`${containerPath(server.container)}/pids.max`]);
        assert.strictEqual(pids, String(LIMITS.pidsLimit));

        // A custom app starting as root gets back only the capabilities it asked for, enough to
        // chown its data and drop to its own user, and the /dev/shm it asked for.
        const image = yield* Lab.nodeRuntime;
        const dropping = yield* TestNode.created(scene, {
          name: "dropping",
          kind: "app",
          process: {
            image,
            user: { uid: 0, gid: 0 },
            entrypoint: ["sleep"],
            cmd: ["3600"],
            stopGraceSeconds: 1,
            capAdd: ["SETGID", "SETUID", "CHOWN"],
            shmSizeBytes: 32 * MiB,
          },
          limits: LIMITS,
          mounts: [{ create: { name: "dropping-data", capBytes: 64 * MiB }, target: "/data" }],
          start: true,
        });
        const droppingContainer = yield* Lab.serverOf(dropping.id);
        yield* isHardened("custom app", droppingContainer, {
          user: "0:0",
          capabilities: CHOWN_SETUID_SETGID,
          root: "rw",
          shared: [],
        });
        const dropped = yield* Lab.exec(droppingContainer, ["bun", "-e", DROP_PROBE]);
        assert.strictEqual(Str.trim(dropped), `1000:1000 shm=${32 * MiB}`);

        // Contained workers run offline, read-only, without capabilities.
        const worker = yield* Lab.workerImage;
        const runner = yield* WorkerRunner;
        const engine = yield* Engine;
        const cases: ReadonlyArray<readonly [WorkerKind, string]> = [
          ["file-helper", "1000:1000"],
          ["resolve-user", "0:0"],
        ];
        for (const [kind, user] of cases) {
          const operationId = yield* Ids.make("op");
          const work = yield* Lab.scratch("worker-");
          const running = yield* Effect.forkScoped(
            runner.run({
              operationId,
              stepIdx: 0,
              kind,
              image: worker,
              entrypoint: ["sleep"],
              command: ["300"],
              ...(user === "0:0"
                ? {}
                : {
                    user: {
                      uid: Ownership.containerUid(1000),
                      gid: Ownership.containerGid(1000),
                    },
                  }),
              mounts: [{ type: "folder", source: work, target: "/v" }],
              deadlineMs: 120_000,
            }),
          );
          const container = yield* Effect.raceFirst(
            Lab.until(
              engine.listContainers({ [Label.operation]: operationId }),
              ([listed]) => listed?.state === "running",
            ).pipe(Effect.flatMap(([listed]) => Effect.fromNullishOr(listed?.id))),
            Effect.flatMap(Fiber.await(running), (exit) =>
              Effect.die(`the ${kind} worker ended first: ${String(exit)}`),
            ),
          );
          const offline = yield* isHardened(kind, container, {
            user,
            capabilities: NO_CAPABILITIES,
            root: "ro",
            shared: [],
          });
          assert.strictEqual(offline.get("interfaces"), "lo", `${kind}: offline`);
          yield* Lab.kill(container);
          const ended = yield* Fiber.await(running);
          assert.isTrue(Exit.isFailure(ended), `${kind}: a killed worker fails its step`);
          yield* Lab.until(
            engine.listContainers({ [Label.operation]: operationId }),
            (left) => left.length === 0,
          );
        }

        // The gateway holds the host network and only NET_BIND_SERVICE.
        const caddyContainer = yield* CaddyContainer;
        const gatewayStatus = yield* caddyContainer.ensureRunning;
        assert.strictEqual(gatewayStatus.state, "running");
        const [gateway] = yield* engine.listContainers({ [Label.kind]: "gateway" });
        assert.isDefined(gateway);
        yield* isHardened("gateway", gateway.id, {
          user: "0:0",
          capabilities: NET_BIND_SERVICE_ONLY,
          root: "ro",
          shared: ["net", "user"],
        });
        yield* Lab.noLockOrderViolations;
      }),
    ),
  );
});
