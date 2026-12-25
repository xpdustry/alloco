import { Ids, Ownership } from "@alloco/contract";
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
import * as Schema from "effect/Schema";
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

class NotYet extends Schema.TaggedError<NotYet>()("NotYet", { detail: Schema.String }) {}

type Hardened = Effect.Success<ReturnType<typeof Lab.inspect>>;

const PROFILE = "alloco-default";

/** Whether this kernel confines containers with AppArmor: then alloco's own profile is promised. */
const apparmor = Effect.map(
  Lab.hostRun("cat", ["/sys/module/apparmor/parameters/enabled"]),
  ({ output }) => Str.trim(output) === "Y",
);

/**
 * What every image alloco runs has: a POSIX shell, `grep`, `mount` and `touch`. Each `key=value`
 * a line; an exit status for every attempt (127: no such command in the image).
 */
const SHELL_PROBE = `
grep -E '^(Uid|Gid|CapEff|CapPrm|CapBnd|NoNewPrivs|Seccomp):' /proc/self/status | tr '\\t' ' ' | sed 's/:/=/'
printf 'apparmor=%s\\n' "$(cat /proc/self/attr/current 2>/dev/null)"
touch /alloco-lab-probe 2>/dev/null; echo "writeRoot=$?"
mount -t tmpfs none /mnt 2>/dev/null; echo "mount=$?"
[ -e /run/containerd/containerd.sock ] && echo "engineSocket=yes"
printf 'uidMap=%s\n' "$(tr -s " " </proc/self/uid_map)"
echo "interfaces=$(ls /sys/class/net | tr '\\n' ' ')"
true
`;

const shellProbe = Effect.fn("shellProbe")(function* (container: string) {
  const said = yield* Lab.exec(container, ["sh", "-c", SHELL_PROBE]);
  const fields = new Map<string, string>();
  for (const line of Str.split(said, "\n")) {
    const at = line.indexOf("=");
    if (at > 0) fields.set(line.slice(0, at), Str.trim(line.slice(at + 1)));
  }
  yield* Effect.logInfo(`inside ${container}`, Object.fromEntries(fields));
  return fields;
});

/** What a server's own Python tries, beyond the shell's: one JSON object. */
const PYTHON_PROBE = `
import ctypes, errno, json, os, socket, time
out = {}
libc = ctypes.CDLL(None, use_errno=True)
def name(code): return errno.errorcode.get(code, str(code))
def call(result):
    if result != 0: raise OSError(ctypes.get_errno(), "")
def attempt(key, run):
    try:
        run()
        out[key] = "ok"
    except OSError as e: out[key] = name(e.errno)
attempt("mount", lambda: call(libc.mount(b"none", b"/mnt", b"tmpfs", 0, None)))
attempt("unshareUser", lambda: call(libc.unshare(0x10000000)))
attempt("rawSocket", lambda: socket.socket(socket.AF_INET, socket.SOCK_RAW, socket.IPPROTO_ICMP).close())
attempt("packetSocket", lambda: socket.socket(socket.AF_PACKET, socket.SOCK_RAW, 0).close())
children, stopped = [], "never"
try:
    for _ in range(4096):
        pid = os.fork()
        if pid == 0:
            time.sleep(60)
            os._exit(0)
        children.append(pid)
except OSError as e: stopped = name(e.errno)
for pid in children: os.kill(pid, 9)
for pid in children: os.waitpid(pid, 0)
out["forked"], out["forkStopped"] = len(children), stopped
out["devices"] = sorted(os.listdir("/dev"))
print(json.dumps(out))
`;

const PythonProbe = Schema.Struct({
  mount: Schema.String,
  unshareUser: Schema.String,
  rawSocket: Schema.String,
  packetSocket: Schema.String,
  forked: Schema.Int,
  forkStopped: Schema.String,
  devices: Schema.Array(Schema.String),
});
const decodePythonProbe = Schema.decodeUnknownEffect(Schema.fromJsonString(PythonProbe));

interface Expected {
  readonly user: string;
  readonly capAdd: ReadonlyArray<string>;
  readonly capEff: string;
  readonly network: "own" | "host";
  readonly rootfs: "read-only" | "writable";
}

/** The baseline every container kind shares, then what `expected` says of this one. */
const assertHardened = (
  what: string,
  { Spec: { process, root, mounts, linux } }: Hardened,
  inside: ReadonlyMap<string, string>,
  expected: Expected,
  confined: boolean,
) => {
  const capabilities = Arr.map(expected.capAdd, (name) => `CAP_${name}`);
  assert.sameMembers([...(process.capabilities?.bounding ?? [])], capabilities, what);
  assert.isTrue(process.noNewPrivileges, `${what}: no-new-privileges`);
  assert.strictEqual(linux.seccomp?.defaultAction, "SCMP_ACT_ERRNO", `${what}: seccomp`);
  if (confined) assert.strictEqual(process.apparmorProfile, PROFILE, `${what}: AppArmor`);
  assert.strictEqual(root.readonly === true, expected.rootfs === "read-only", `${what}: root`);
  const pids = linux.resources?.pids?.limit ?? 0;
  assert.isAbove(pids, 0, `${what}: a pids limit`);
  assert.isAtMost(pids, 4096, `${what}: a pids limit`);
  const own = Arr.map(linux.namespaces, ({ type }) => type);
  assert.includeMembers(own, ["pid", "ipc", "uts", "mount", "cgroup"], `${what}: namespaces`);
  assert.strictEqual(own.includes("network"), expected.network === "own", `${what}: network`);
  assert.isFalse(
    Arr.some(mounts, ({ source }) =>
      /containerd\.sock|^\/run\/containerd$|^\/$/u.test(source ?? ""),
    ),
    `${what}: no engine socket mounted`,
  );
  assert.strictEqual(`${process.user.uid}:${process.user.gid}`, expected.user, `${what}: user`);
  if (expected.network === "own") {
    assert.include(own, "user", `${what}: a user namespace`);
    const [, hostId = "0"] = Str.split(Str.trim(inside.get("uidMap") ?? ""), " ");
    assert.isAtLeast(Number(hostId), 65_536, `${what}: root inside is nobody on the host`);
  }

  const [uid, gid] = Str.split(expected.user, ":");
  assert.strictEqual(Str.split(inside.get("Uid") ?? "", /\s+/u)[0], uid, `${what}: uid inside`);
  assert.strictEqual(Str.split(inside.get("Gid") ?? "", /\s+/u)[0], gid, `${what}: gid inside`);
  assert.strictEqual(inside.get("CapEff"), expected.capEff, `${what}: effective capabilities`);
  assert.strictEqual(inside.get("CapBnd"), expected.capEff, `${what}: bounding set`);
  assert.strictEqual(inside.get("NoNewPrivs"), "1", `${what}: NoNewPrivs inside`);
  assert.strictEqual(inside.get("Seccomp"), "2", `${what}: a seccomp filter inside`);
  if (confined) {
    // Newer kernels name the unconfined profile it was stacked on. The container keeps both limits.
    assert.include(
      [`${PROFILE} (enforce)`, `${PROFILE}//&unconfined (enforce)`],
      inside.get("apparmor"),
      `${what}: AppArmor`,
    );
  }
  const refused = (key: string) => {
    const status = inside.get(key);
    assert.isDefined(status, `${what}: ${key} tried`);
    assert.notStrictEqual(status, "0", `${what}: ${key} refused`);
    assert.notStrictEqual(status, "127", `${what}: ${key} has a command to try with`);
  };
  if (expected.rootfs === "read-only") refused("writeRoot");
  refused("mount");
  assert.isFalse(inside.has("engineSocket"), `${what}: no engine socket inside`);
};

layer(Lab.platform, { excludeTestServices: true })("Lab: container hardening", (it) => {
  it.effect("hardens servers, contained workers and the gateway on the live kernel", () =>
    Lab.live(() =>
      Effect.gen(function* () {
        const confined = yield* apparmor;
        const scene = yield* Lab.setUp("/etc/eula.txt");
        const server = yield* Lab.probeServer(scene, { name: "hardened", limits: LIMITS });
        const found = yield* Lab.inspect(server.container);
        const inside = yield* shellProbe(server.container);
        assertHardened(
          "server",
          found,
          inside,
          {
            user: "1000:1000",
            capAdd: [],
            capEff: NO_CAPABILITIES,
            network: "own",
            rootfs: "writable",
          },
          confined,
        );
        assert.strictEqual(found.Spec.linux.resources?.pids?.limit, LIMITS.pidsLimit);
        assert.deepStrictEqual(
          Arr.filter(Str.split(inside.get("interfaces") ?? "", " "), Str.isNonEmpty),
          ["eth0", "lo"],
          "its own network namespace: the project bridge and loopback",
        );

        const tried = yield* Effect.flatMap(
          Lab.exec(server.container, ["python3", "-c", PYTHON_PROBE]),
          decodePythonProbe,
        );
        yield* Effect.logInfo("the server's own attempts", tried);
        assert.strictEqual(tried.mount, "EPERM");
        assert.strictEqual(tried.unshareUser, "EPERM");
        assert.strictEqual(tried.rawSocket, "EPERM");
        assert.strictEqual(tried.packetSocket, "EPERM");
        assert.strictEqual(tried.forkStopped, "EAGAIN", "the pids limit stops a fork bomb");
        assert.isBelow(tried.forked, LIMITS.pidsLimit);
        assert.isFalse(
          Arr.some(tried.devices, (device) =>
            /^(sd|vd|nvme|xvd|loop|dm-|mem$|kmem$)/u.test(device),
          ),
          `no host block or memory device in /dev: ${Arr.join(tried.devices, " ")}`,
        );
        // The server still serves after all of it: nothing it tried took it down.
        yield* Lab.ask(server.unitId, "ping", "pong hardened");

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
        const droppingFound = yield* Lab.inspect(droppingContainer);
        const droppingInside = yield* shellProbe(droppingContainer);
        assertHardened(
          "custom app",
          droppingFound,
          droppingInside,
          {
            user: "0:0",
            capAdd: ["CHOWN", "SETUID", "SETGID"],
            capEff: CHOWN_SETUID_SETGID,
            network: "own",
            rootfs: "writable",
          },
          confined,
        );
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
            Lab.eventually(
              Effect.gen(function* () {
                const [listed] = yield* engine.listContainers({ [Label.operation]: operationId });
                if (listed?.state !== "running") {
                  return yield* NotYet.make({ detail: `${kind}: ${listed?.state ?? "none"}` });
                }
                return listed.id;
              }),
            ),
            Effect.flatMap(Fiber.await(running), (exit) =>
              Effect.die(`the ${kind} worker ended first: ${String(exit)}`),
            ),
          );
          const workerFound = yield* Lab.inspect(container);
          const workerInside = yield* shellProbe(container);
          assertHardened(
            kind,
            workerFound,
            workerInside,
            {
              user,
              capAdd: [],
              capEff: NO_CAPABILITIES,
              network: "own",
              rootfs: "read-only",
            },
            confined,
          );
          assert.deepStrictEqual(
            Arr.filter(Str.split(workerInside.get("interfaces") ?? "", " "), Str.isNonEmpty),
            ["lo"],
            `${kind}: offline`,
          );
          yield* Lab.kill(container);
          const ended = yield* Fiber.await(running);
          assert.isTrue(Exit.isFailure(ended), `${kind}: a killed worker fails its step`);
          yield* Lab.eventually(
            Effect.gen(function* () {
              const left = yield* engine.listContainers({ [Label.operation]: operationId });
              if (left.length > 0) return yield* NotYet.make({ detail: `${kind} still there` });
            }),
          );
        }

        // The gateway holds the host network and only NET_BIND_SERVICE.
        const caddyContainer = yield* CaddyContainer;
        const gatewayStatus = yield* caddyContainer.ensureRunning;
        assert.strictEqual(gatewayStatus.state, "running");
        const [gateway] = yield* engine.listContainers({ [Label.kind]: "gateway" });
        assert.isDefined(gateway);
        const gatewayFound = yield* Lab.inspect(gateway.id);
        const gatewayInside = yield* shellProbe(gateway.id);
        assertHardened(
          "gateway",
          gatewayFound,
          gatewayInside,
          {
            user: "0:0",
            capAdd: ["NET_BIND_SERVICE"],
            capEff: NET_BIND_SERVICE_ONLY,
            network: "host",
            rootfs: "read-only",
          },
          confined,
        );
        yield* Lab.noLockOrderViolations;
      }),
    ),
  );
});
