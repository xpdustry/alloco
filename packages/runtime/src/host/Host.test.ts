import * as NodeChildProcess from "node:child_process";
import * as NodeDgram from "node:dgram";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeProcess from "node:process";

import { assert, describe, it } from "@effect/vitest";
import * as Config from "effect/Config";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Walks from "./DirectoryWalks.ts";
import * as Native from "./Native.ts";
import { hostGid, hostUid } from "./Ownership.ts";
import * as PinnedPath from "./PinnedPath.ts";
import * as ProgramMount from "./ProgramMount.ts";
import * as ProjectQuota from "./ProjectQuota.ts";
import { ME, mode, scene, write } from "./TestHost.ts";

const PORTS = { httpPort: 80, httpsPort: 443 };
const text = (chunks: ReadonlyArray<Uint8Array>) => Buffer.concat(chunks).toString();
const tagOf = <A, R>(effect: Effect.Effect<A, { readonly _tag: string }, R>) =>
  Effect.map(Effect.flip(effect), ({ _tag }) => _tag);

/** Runs `change` once, right after a file system call of `node:fs` opened `path`. */
const afterOpen = (suffix: string, change: () => void) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const nodeFS = NodeProcess.getBuiltinModule("node:fs");
      const real = nodeFS.openSync;
      let pending = true;
      const wrapped = (...args: Parameters<typeof real>) => {
        const fd = real(...args);
        if (pending && String(args[0]).endsWith(suffix)) {
          pending = false;
          change();
        }
        return fd;
      };
      Object.assign(nodeFS, { openSync: wrapped });
      NodeModule.syncBuiltinESMExports();
      return () => {
        Object.assign(nodeFS, { openSync: real });
        NodeModule.syncBuiltinESMExports();
      };
    }),
    (restore) => Effect.sync(restore),
  );

/** Makes the first `fs.read` start late, as on a slow disk, and says what it returned. */
const slowRead = Effect.acquireRelease(
  Effect.sync(() => {
    const nodeFS = NodeProcess.getBuiltinModule("node:fs");
    const real = nodeFS.read;
    const entered = Deferred.makeUnsafe<void>();
    const returned = Deferred.makeUnsafe<NodeJS.ErrnoException | null>();
    const wrapped = (
      fd: number,
      buffer: NodeJS.ArrayBufferView,
      offset: number,
      length: number,
      position: number | null,
      callback: (error: NodeJS.ErrnoException | null, bytesRead: number) => void,
    ) => {
      Deferred.doneUnsafe(entered, Exit.void);
      // oxlint-disable-next-line effecttsgo/global-timers -- plays a slow disk under Node's own fs, outside any fiber.
      setTimeout(() => {
        real(fd, buffer, offset, length, position, (error, bytesRead) => {
          Deferred.doneUnsafe(returned, Exit.succeed(error));
          callback(error, bytesRead);
        });
      }, 50);
    };
    Object.assign(nodeFS, { read: wrapped });
    NodeModule.syncBuiltinESMExports();
    return {
      entered,
      returned,
      restore: () => {
        Object.assign(nodeFS, { read: real });
        NodeModule.syncBuiltinESMExports();
      },
    };
  }),
  (read) => Effect.sync(read.restore),
);

describe("a path a server can change", () => {
  it.effect("is refused at a symlink, a file on the way, or when it leaves the root", () =>
    Effect.gen(function* () {
      const { host, dir, outside } = yield* scene();
      write(`${outside}/secret`, "x");
      write(`${dir}/server.jar`);
      NodeFS.symlinkSync(outside, `${dir}/link`);
      NodeFS.symlinkSync(`${outside}/secret`, `${dir}/leaf`);
      const uses = (path: string) => [
        host.statPath(dir, path),
        host.readFile(dir, path, { maxBytes: 64 }),
        Stream.runDrain(host.streamFile(dir, path, { size: 1 })),
        host.removePath(dir, path),
      ];
      const cases = [
        ["link/secret", "SymlinkRefused"],
        ["link", "SymlinkRefused"],
        ["leaf", "SymlinkRefused"],
        ["server.jar/inner", "HostFsError"],
        ["../etc/passwd", "HostFsError"],
        ["/etc/passwd", "HostFsError"],
        ["server.jar\0/../..", "HostFsError"],
        ["", "HostFsError"],
      ] as const;
      for (const [path, expected] of cases) {
        const tags = yield* Effect.forEach(uses(path), (use) => tagOf(use), { concurrency: 1 });
        assert.deepStrictEqual(tags, [expected, expected, expected, expected], path);
      }
      const verified = yield* tagOf(host.verifyNoSymlinkPath(dir, "link/x"));
      const listed = yield* tagOf(host.listDir(dir, "link", { limit: 1 }));
      const tree = yield* tagOf(host.removeTree(`${dir}/link`));
      assert.deepStrictEqual([verified, listed, tree], Array(3).fill("SymlinkRefused"));
      assert.deepStrictEqual(NodeFS.readdirSync(outside), ["secret"]);
      const { missing } = yield* host.verifyNoSymlinkPath(dir, "a/b");
      assert.deepStrictEqual(missing, [`${dir}/a`, `${dir}/a/b`]);
    }),
  );

  it("is refused with a NUL, where libc would cut it short", () => {
    assert.throws(() => PinnedPath.segmentsOf("/srv", "server.jar\0.txt"), "holds a NUL byte");
  });

  it.effect("stays in the folder that was opened when a symlink takes its place", () =>
    Effect.gen(function* () {
      const { dir, outside } = yield* scene();
      NodeFS.mkdirSync(`${dir}/a`);
      yield* afterOpen("/a", () => {
        NodeFS.renameSync(`${dir}/a`, `${dir}/moved`);
        NodeFS.symlinkSync(outside, `${dir}/a`);
      });
      const pin = PinnedPath.pin(dir, ["a", "child"], { mode: mode(0o755) });
      assert.isDefined(pin);
      if (pin !== undefined) PinnedPath.unpin(pin);
      assert.deepStrictEqual(NodeFS.readdirSync(`${dir}/moved`), ["child"]);
      assert.deepStrictEqual(NodeFS.readdirSync(outside), []);
    }),
  );
});

describe("reading", () => {
  it.effect("stats and reads a file up to the cap, whatever size it says it has", () =>
    Effect.gen(function* () {
      const { host, dir } = yield* scene();
      write(`${dir}/exact`, new Uint8Array(200_000));
      NodeChildProcess.execFileSync("mkfifo", [`${dir}/pipe`]);
      const info = yield* host.statPath(dir, "exact");
      assert.deepInclude(Option.getOrUndefined(info), { type: "file", size: 200_000, ...ME });
      const read = yield* host.readFile(dir, "exact", { maxBytes: 200_000 });
      assert.strictEqual(Option.getOrUndefined(read)?.content.length, 200_000);
      const over = yield* Effect.flip(host.readFile(dir, "exact", { maxBytes: 199_999 }));
      assert.include(over, { _tag: "FileUnreadable", reason: "larger than 199999 bytes" });
      const pipe = yield* Effect.flip(host.readFile(dir, "pipe", { maxBytes: 10 }));
      assert.include(pipe, { _tag: "FileUnreadable", reason: "not a regular file" });
      // procfs files say they are empty and then read as long as they are.
      const proc = host.readFile(`/proc/${NodeProcess.pid}`, "status", { maxBytes: 8 });
      const grown = yield* tagOf(proc);
      assert.strictEqual(grown, "FileUnreadable");
      const gone = yield* host.readFile(dir, "nope/deeper", { maxBytes: 10 });
      assert.isTrue(Option.isNone(gone));
    }),
  );

  it.effect("streams a file of the size it was measured at, a longer log cut, or a range", () =>
    Effect.gen(function* () {
      const { host, dir } = yield* scene();
      const bytes = new Uint8Array(200_000).map((_, index) => index % 251);
      write(`${dir}/image.tar`, bytes);
      const send = (options: Parameters<typeof host.streamFile>[2]) =>
        Stream.runCollect(host.streamFile(dir, "image.tar", options));
      const slice = (from: number, to: number) => Buffer.from(bytes.subarray(from, to));
      const whole = yield* send({ size: 200_000 });
      assert.deepStrictEqual(Buffer.concat(whole), slice(0, 200_000));
      assert.isAbove(whole.length, 2, "read in chunks, never held whole");
      const cut = yield* send({ size: 100_000, grown: "cut" });
      assert.deepStrictEqual(Buffer.concat(cut), slice(0, 100_000));
      const range = yield* send({ size: 200_000, range: { offset: 65_000, length: 70_000 } });
      assert.deepStrictEqual(Buffer.concat(range), slice(65_000, 135_000));
      const longer = yield* Effect.flip(send({ size: 199_999 }));
      const shorter = yield* Effect.flip(send({ size: 200_001, grown: "cut" }));
      assert.deepStrictEqual([longer._tag, shorter._tag], ["FileUnreadable", "FileUnreadable"]);
      const truncated = yield* host.streamFile(dir, "image.tar", { size: 200_000 }).pipe(
        Stream.tap(() => Effect.sync(() => NodeFS.truncateSync(`${dir}/image.tar`, 0))),
        Stream.runDrain,
        Effect.flip,
      );
      assert.include(truncated, { reason: "changed size while it was read" });
    }),
  );

  it.effect("keeps a file open until a read already started returns, when the stream stops", () =>
    Effect.gen(function* () {
      const { host, dir } = yield* scene();
      write(`${dir}/clip.webm`, new Uint8Array(4096));
      const read = yield* slowRead;
      const stream = host.streamFile(dir, "clip.webm", { size: 4096 });
      const fiber = yield* Effect.forkChild(Stream.runDrain(stream));
      yield* Deferred.await(read.entered);
      yield* Fiber.interrupt(fiber);
      const error = yield* Deferred.await(read.returned);
      assert.isNull(error);
    }),
  );

  it.effect("lists the first names in order, without those that are not UTF-8", () =>
    Effect.gen(function* () {
      const { host, dir, outside } = yield* scene();
      NodeFS.mkdirSync(`${dir}/world/region`, { recursive: true });
      write(`${dir}/world/level.dat`, "twelve bytes");
      write(`${dir}/world/two\nlines`);
      write(`${dir}/world/caf\uFFFD.dat`);
      NodeFS.symlinkSync(outside, `${dir}/world/escape`);
      NodeFS.writeFileSync(
        Buffer.concat([Buffer.from(`${dir}/world/`), Buffer.from("caf\xE9.dat", "latin1")]),
        "",
      );
      const list = (path: string, limit: number) =>
        Effect.map(host.listDir(dir, path, { limit }), (found) =>
          found._tag === "listed"
            ? { names: found.entries.map(({ name, type }) => `${name} ${type}`), ...found }
            : found,
        );
      const names = [
        "caf\uFFFD.dat file",
        "escape symlink",
        "level.dat file",
        "region directory",
        "two\nlines file",
      ];
      const all = yield* list("world", 5);
      assert.deepInclude(all, { names, truncated: false });
      const first = yield* list("world", 2);
      assert.deepInclude(first, { names: names.slice(0, 2), truncated: true });
      const others = yield* Effect.forEach(
        ["nope", "nope/deeper", "world/level.dat"],
        (path) => Effect.map(list(path, 1), ({ _tag }) => _tag),
        { concurrency: 1 },
      );
      assert.deepStrictEqual(others, ["missing", "missing", "notDirectory"]);
    }),
  );
});

describe("removing", () => {
  it.effect("takes a whole tree of any depth and shape, never what a symlink points to", () =>
    Effect.gen(function* () {
      const { host, dir, outside } = yield* scene();
      write(`${outside}/keep`, "x");
      write(`${dir}/tree/${"d/".repeat(300)}last`);
      write(`${dir}/tree/private/file`);
      NodeFS.symlinkSync(outside, `${dir}/tree/escape`);
      NodeFS.writeFileSync(
        Buffer.concat([Buffer.from(`${dir}/tree/`), Buffer.from([0x62, 0xff])]),
        "",
      );
      write(`${dir}/single`);
      const removals = yield* Effect.forEach(
        ["tree/private", "tree", "tree", "single", "nope/x"],
        (path) => host.removePath(dir, path),
        { concurrency: 1 },
      );
      assert.deepStrictEqual(removals, ["removed", "removed", "missing", "removed", "missing"]);
      yield* host.removeTree(`${dir}/never/there`);
      assert.deepStrictEqual(NodeFS.readdirSync(dir), []);
      assert.deepStrictEqual(NodeFS.readdirSync(outside), ["keep"]);
    }),
  );
});

describe("measuring", () => {
  const SMALL: Walks.Limits = { depth: 16, entries: 500, ms: 60_000 };

  it.effect("counts blocks on disk and each inode once, following no symlink", () =>
    Effect.gen(function* () {
      const { host, dir, outside } = yield* scene();
      write(`${outside}/huge`, new Uint8Array(1024 * 1024));
      write(`${dir}/world/level.dat`, new Uint8Array(8192));
      NodeFS.linkSync(`${dir}/world/level.dat`, `${dir}/world/level.bak`);
      NodeFS.symlinkSync(outside, `${dir}/escape`);
      write(`${dir}/sparse`);
      NodeFS.truncateSync(`${dir}/sparse`, 16 * 1024 * 1024);
      const seen: Array<string> = [];
      const walked = yield* host.walkTree(dir, (path, { type, size }) => {
        seen.push(type === "file" ? `${path.toString()} ${size}` : path.toString());
      });
      assert.deepStrictEqual(seen.toSorted(), [
        "",
        "escape",
        `sparse ${16 * 1024 * 1024}`,
        "world",
        "world/level.bak 8192",
        "world/level.dat 8192",
      ]);
      assert.strictEqual(walked.inodesUsed, 5);
      assert.isAtLeast(walked.bytesUsed, 8192);
      assert.isBelow(walked.bytesUsed, 1024 * 1024);
    }),
  );

  it.effect("says that a tree beyond its limits is unmeasured, and closes what it opened", () =>
    Effect.gen(function* () {
      const { dir } = yield* scene();
      write(`${dir}/deep/${"d/".repeat(40)}last`);
      for (let index = 0; index < 600; index += 1) write(`${dir}/wide/${index}`);
      const opened = () => NodeFS.readdirSync("/proc/self/fd").length;
      const before = opened();
      const reason = (path: string, limits: Walks.Limits) =>
        Effect.map(Walks.measure(`${dir}/${path}`, limits), ({ unmeasured }) => unmeasured);
      const deep = yield* reason("deep", SMALL);
      const wide = yield* reason("wide", SMALL);
      const late = yield* reason("wide", { ...SMALL, ms: -1 });
      assert.deepStrictEqual(deep, { reason: "depth", path: "d/".repeat(16).slice(0, -1) });
      assert.deepStrictEqual([wide?.reason, late?.reason], ["entries", "time"]);
      assert.strictEqual(opened(), before);
    }),
  );

  it.effect("keeps a usage for a minute, unless it is invalidated", () =>
    Effect.gen(function* () {
      const { host, dir } = yield* scene();
      const inodes = Effect.map(host.walkDiskUsage(dir), ({ inodesUsed }) => inodesUsed);
      const first = yield* inodes;
      write(`${dir}/one`);
      const cached = yield* inodes;
      yield* TestClock.adjust("60 seconds");
      const aged = yield* inodes;
      write(`${dir}/two`);
      yield* host.invalidateDiskUsageCache(dir);
      const fresh = yield* inodes;
      assert.deepStrictEqual([first, cached, aged, fresh], [1, 1, 2, 3]);
    }),
  );

  it.effect("measures once for those who ask together, and again after a change meanwhile", () =>
    Effect.gen(function* () {
      const { host, dir } = yield* scene();
      const asking = { startImmediately: true };
      const first = yield* Effect.forkChild(host.walkDiskUsage(dir), asking);
      const second = yield* Effect.forkChild(host.walkDiskUsage(dir), asking);
      write(`${dir}/late`);
      yield* host.invalidateDiskUsageCache(dir);
      const [one, two] = yield* Fiber.joinAll([first, second]);
      assert.strictEqual(one, two, "the same measurement");
      const fresh = yield* host.walkDiskUsage(dir);
      assert.notStrictEqual(fresh, one);
      assert.strictEqual(fresh.inodesUsed, 2);
    }),
  );

  const walkLocked = Effect.gen(function* () {
    const { host, dir } = yield* scene();
    NodeFS.mkdirSync(`${dir}/locked/inner`, { recursive: true });
    NodeFS.chmodSync(`${dir}/locked`, 0o000);
    yield* Effect.addFinalizer(() => Effect.sync(() => NodeFS.chmodSync(`${dir}/locked`, 0o700)));
    return yield* host.walkDiskUsage(dir);
  });

  it.effect(
    "fails on a directory it may not open, rather than report too little",
    () => Effect.flip(walkLocked),
    { tags: ["unprivileged"] },
  );

  it.effect(
    "enters a directory locked to mode 000 as root, as the node runs",
    () => Effect.map(walkLocked, ({ inodesUsed }) => assert.strictEqual(inodesUsed, 3)),
    { tags: ["root"] },
  );
});

describe("programs in a directory mounted noexec", () => {
  const sh = (script: string) =>
    Effect.sync(() => NodeChildProcess.execFileSync("sh", ["-euc", script]).toString());

  it.effect(
    "run once it has a mount of its own, which keeps its files",
    () =>
      Effect.gen(function* () {
        const { host, dir: base } = yield* scene();
        yield* Effect.acquireRelease(
          sh(`mount -t tmpfs -o noexec,nosuid,nodev tmpfs ${base}`),
          () => sh(`umount ${base}/managed 2>/dev/null || true; umount ${base}`),
        );
        const dir = `${base}/managed`;
        const program = `${dir}/unt_1/run`;
        write(program, "#!/bin/sh\necho ran\n");
        NodeFS.chmodSync(program, 0o500);
        const refused = yield* Effect.exit(sh(program));
        assert.isTrue(Exit.isFailure(refused), "noexec");
        const mounts = sh(`grep -F ' ${base}/' /proc/self/mountinfo`);
        yield* host.allowPrograms(dir);
        const ran = yield* sh(program);
        const made = yield* mounts;
        assert.strictEqual(ran, "ran\n");
        assert.match(made, /nosuid,nodev/u);
        assert.lengthOf(made.trim().split("\n"), 1, "only over the directory");
        yield* host.allowPrograms(dir);
        const again = yield* mounts;
        assert.strictEqual(again, made);
        yield* sh(`umount ${dir}`);
        assert.deepStrictEqual(NodeFS.readdirSync(dir), [], "no secret is left below the mount");
      }),
    { tags: ["root"] },
  );

  it.effect(
    "get no mount that alloco itself does not see",
    () =>
      Effect.gen(function* () {
        const { dir } = yield* scene();
        write(`${dir}/kept`, "kept");
        const isolated = yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeChildProcess.spawn("unshare", ["--mount", "--propagation=private", "sleep", "60"]),
          ),
          (child) => Effect.sync(() => child.kill()),
        );
        const pid = String(isolated.pid);
        yield* sh(
          `timeout 10 sh -c 'until [ "$(cat /proc/${pid}/comm)" = sleep ]; do sleep 0.05; done'`,
        );
        const mounting = (script: string) =>
          NodeChildProcess.spawnSync(
            "nsenter",
            ["--mount=/proc/1/ns/mnt", "sh", "-euc", script, "sh", dir, pid],
            { encoding: "utf8" },
          );
        const ran = mounting(ProgramMount.MOUNT);
        assert.strictEqual(ran.status, 1);
        assert.include(ran.stderr, "does not reach alloco");
        const full = mounting(`cp() { command cp "$@"; return 7; }\n${ProgramMount.MOUNT}`);
        assert.strictEqual(full.status, 7, "a copy cut short");
        assert.isFalse(NodeFS.existsSync(`${dir}.next`), "no copy of a secret is left beside");
        assert.notInclude(NodeFS.readFileSync("/proc/1/mountinfo", "utf8"), dir);
        assert.strictEqual(NodeFS.readFileSync(`${dir}/kept`, "utf8"), "kept");
      }),
    { tags: ["root"] },
  );
});

describe("the node", () => {
  it.effect("reads what the kernel says of itself, its networks and its disks", () =>
    Effect.gen(function* () {
      const { host, dir, outside: volumes } = yield* scene();
      const node = yield* scene({ root: dir });
      const probe = node.host.probeNode({ volumesDir: volumes, gatewayPorts: PORTS });
      const bare = yield* probe;
      assert.deepInclude(bare, {
        lsm: { kind: "none", detail: "neither AppArmor nor SELinux is enabled" },
        routes: [],
      });
      assert.strictEqual(bare.cgroup.version, "none");

      const mount = (point: string, options: string) =>
        `1 1 8:1 / ${point} rw,relatime shared:1 - ext4 /dev/sda1 ${options}\n`;
      const socket = (local: string, remote: string, state: string) =>
        `   0: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000 0 0 1\n`;
      const heading = "  sl  local_address rem_address   st\n";
      const files = {
        "proc/sys/kernel/osrelease": "6.12.116+deb13-amd64\n",
        "sys/fs/cgroup/cgroup.controllers": "cpuset cpu memory pids\n",
        "sys/module/apparmor/parameters/enabled": "Y\n",
        "proc/self/mountinfo": mount("/", "rw") + mount(volumes, "rw,prjquota"),
        "proc/net/tcp":
          heading +
          socket("00000000:01BB", "00000000:0000", "0A") +
          socket("0A000001:0050", "0A000002:D431", "01"),
        // A game on 6567, and an outbound DNS lookup on an ephemeral port.
        "proc/net/udp":
          heading +
          socket("00000000:19A7", "00000000:0000", "07") +
          socket("0100007F:A3F2", "3500007F:0035", "01"),
        "proc/net/route": [
          "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT",
          "eth0\t00000000\t0100A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0",
          "eth0\t0001A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0",
          "down0\t00002A0A\t00000000\t0000\t0\t0\t0\t0000FFFF\t0\t0\t0",
        ].join("\n"),
        // A public address, a unique local one, and a public one that is a duplicate.
        "proc/net/if_inet6": [
          "20010db8000000000000000000000001 02 40 00 80 eth0",
          "fd000000000000000000000000000001 02 40 00 80 eth0",
          "20010db8000000000000000000000002 02 40 00 88 eth0",
        ].join("\n"),
        "proc/net/ipv6_route": `${"0".repeat(32)} 00 ${"0".repeat(32)} 00 ${"0".repeat(32)} 00000400 00000001 00000000 00000003 eth0`,
      };
      for (const [file, content] of Object.entries(files)) write(`${dir}/${file}`, content);
      const found = yield* probe;
      assert.deepInclude(found, {
        kernelVersion: "6.12.116+deb13-amd64",
        cgroup: { version: "2", cpu: true, memory: true, pids: true, io: false },
        lsm: { kind: "apparmor", detail: "AppArmor enabled" },
        projectQuota: { supported: true, fsType: "ext4", detail: "ext4 with project quotas" },
        portsFree: { http: true, https: false },
        ipv6: { addresses: ["2001:db8::1"], defaultRoute: true },
        routes: [
          { device: "eth0", destination: "0.0.0.0/0" },
          { device: "eth0", destination: "192.168.1.0/24" },
        ],
      });
      assert.isAbove(found.storageHeadroom.totalBytes, 0);
      const ports = yield* node.host.portsInUse;
      assert.deepStrictEqual(ports, { tcp: new Set([443]), udp: new Set([6567]) });

      write(`${dir}/proc/sys/kernel/osrelease`, "5.10.0\n");
      const old = yield* probe;
      assert.isFalse(old.projectQuota.supported);
      const shared = yield* host.inMemory("/dev/shm");
      const proc = yield* host.inMemory("/proc");
      assert.deepStrictEqual([shared, proc], [true, false]);
    }),
  );

  it.live("finds the ports that processes hold in the real /proc", () =>
    Effect.gen(function* () {
      const { host } = yield* scene();
      const tcp = NodeNet.createServer();
      const udp = NodeDgram.createSocket("udp4");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          tcp.close();
          udp.close();
        }),
      );
      yield* Effect.callback<void>((resume) => {
        tcp.listen(0, "127.0.0.1", () => udp.bind(0, "127.0.0.1", () => resume(Effect.void)));
      });
      const address = tcp.address();
      const inUse = yield* host.portsInUse;
      assert.isTrue(inUse.udp.has(udp.address().port));
      assert.isTrue(typeof address === "object" && inUse.tcp.has(address?.port ?? 0));
    }).pipe(Effect.scoped),
  );

  it.effect("reads a container's cgroup, and says when it is gone", () =>
    Effect.gen(function* () {
      const { host, dir } = yield* scene();
      write(`${dir}/cpu.stat`, "usage_usec 1200345\nuser_usec 1000000\n");
      write(`${dir}/memory.current`, "104857600\n");
      write(`${dir}/memory.max`, "536870912\n");
      write(`${dir}/memory.swap.max`, "max\n");
      write(`${dir}/memory.events`, "low 0\noom 2\noom_kill 1\n");
      write(`${dir}/pids.current`, "17\n");
      const metrics = yield* host.readCgroupMetrics(dir);
      assert.deepStrictEqual(metrics, {
        cpu: { usageUsec: 1_200_345 },
        memory: {
          current: 104_857_600,
          max: 536_870_912,
          swapMax: "max",
          events: { oomKill: 1 },
        },
        io: null,
        pids: { current: 17, max: null },
      });
      const gone = yield* tagOf(host.readCgroupMetrics(`${dir}/gone`));
      assert.strictEqual(gone, "CgroupNotFound");
    }),
  );

  it.effect("counts a write to a RAID1 array once, not once more per disk", () =>
    Effect.gen(function* () {
      const {
        host,
        dir,
        outside: cgroup,
      } = yield* scene().pipe(
        Effect.flatMap(({ dir: root, outside }) =>
          Effect.map(scene({ root }), (node) => ({ host: node.host, dir: root, outside })),
        ),
      );
      const add = (name: string, id: string, under: ReadonlyArray<string> = []) => {
        const device = `${dir}/sys/devices/${name}`;
        write(`${device}/dev`, `${id}\n`);
        NodeFS.mkdirSync(`${device}/slaves`);
        for (const each of under) {
          NodeFS.symlinkSync(
            `${dir}/sys/devices/${each}`,
            `${device}/slaves/${each.replace("/", "-")}`,
          );
        }
        NodeFS.symlinkSync(device, `${dir}/sys/dev/block/${id}`);
      };
      NodeFS.mkdirSync(`${dir}/sys/dev/block`, { recursive: true });
      for (const disk of ["0", "1"]) {
        add(`nvme${disk}`, `259:${disk}`);
        add(`nvme${disk}/part`, `259:1${disk}`);
        write(`${dir}/sys/devices/nvme${disk}/part/partition`, "4\n");
      }
      add("md126", "9:126", ["nvme0/part", "nvme1/part"]);
      add("dm-0", "254:0", ["md126"]);
      const cases = [
        [["259:0", "259:1", "9:126"], 100],
        [["259:0", "259:1", "9:126", "254:0"], 100],
        [["259:0", "8:0"], 200],
      ] as const;
      for (const [devices, readBytes] of cases) {
        const lines = devices.map((id) => `${id} rbytes=100 wbytes=200 rios=1 wios=1\n`);
        write(`${cgroup}/io.stat`, lines.join(""));
        const { io } = yield* host.readCgroupMetrics(cgroup);
        assert.deepStrictEqual(io, { readBytes, writeBytes: readBytes * 2 });
      }
    }),
  );

  it.effect("has one holder of the store lock, and no descriptor left of the others", () =>
    Effect.gen(function* () {
      const { host, dir } = yield* scene();
      const lock = host.acquireStoreLock(`${dir}/store.lock`);
      const holder = yield* Scope.make();
      yield* Scope.provide(lock, holder);
      const opened = () => NodeFS.readdirSync("/proc/self/fd").length;
      const before = opened();
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const refused = yield* tagOf(lock);
        assert.strictEqual(refused, "LockHeld");
      }
      assert.strictEqual(opened(), before);
      yield* Scope.close(holder, Exit.void);
      yield* lock;
    }),
  );

  it.effect(
    "gives a written file to the user and group asked for",
    () =>
      Effect.gen(function* () {
        const { host, dir } = yield* scene();
        const owner = { uid: hostUid(1000), gid: hostGid(4242) };
        yield* host.writeFileAt(dir, "shared", new Uint8Array(), { mode: mode(0o660), ...owner });
        const { uid, gid } = NodeFS.statSync(`${dir}/shared`);
        assert.deepStrictEqual([uid, gid], [1000, 4242]);
      }),
    { tags: ["root"] },
  );

  it.effect("carries what is written into a pipe, until its end", () =>
    Effect.gen(function* () {
      const { host, dir } = yield* scene();
      const pipe = yield* host.openPipe(`${dir}/pipe`, ME);
      const reading = yield* Effect.forkChild(Stream.runCollect(pipe.bytes));
      NodeFS.writeFileSync(`${dir}/pipe`, "image");
      yield* pipe.end;
      const read = yield* Fiber.join(reading);
      assert.strictEqual(text(read), "image");
    }),
  );
});

describe("project quotas", () => {
  it("keep a directory's other flags, the highest one included", () => {
    assert.strictEqual(Native.inheriting(0x80_00_00_08), 0x80_00_02_08);
  });

  it("are missing only where the filesystem has none, never when a call is refused", () => {
    const refusal = (code: string) =>
      ProjectQuota.refusal("/srv", "set quota", Object.assign(new Error(code), { code }))._tag;
    assert.deepStrictEqual(
      ["ENOTTY", "ENOSYS", "EOPNOTSUPP"].map(refusal),
      Array(3).fill("QuotaUnavailable"),
    );
    assert.deepStrictEqual(
      ["EPERM", "ESRCH", "EACCES", "EINVAL"].map(refusal),
      Array(4).fill("QuotaError"),
    );
  });

  it.effect("fail on a real filesystem that refuses them, and change nothing", () =>
    Effect.gen(function* () {
      const { host } = yield* scene();
      const directory = yield* Config.String("ALLOCO_TEST_HOST_TMPDIR");
      const dir = NodeFS.mkdtempSync(`${directory}/alloco-quota-`);
      yield* Effect.addFinalizer(() => Effect.sync(() => NodeFS.rmdirSync(dir)));
      const limit = { projectId: 4242, bytesCap: 1024 * 1024, inodesCap: 100 };
      const { projectQuota } = yield* host.probeNode({ volumesDir: dir, gatewayPorts: PORTS });
      const set = yield* Effect.result(host.setVolumeQuota(dir, limit));
      if (projectQuota.supported && set._tag === "Success") {
        const { bytesCap, inodesCap } = yield* host.getVolumeQuotaUsage(dir, 4242);
        assert.deepStrictEqual({ projectId: 4242, bytesCap, inodesCap }, limit);
        return;
      }
      const read = yield* tagOf(host.getVolumeQuotaUsage(dir, 4242));
      assert.include(["QuotaError", "QuotaUnavailable"], read);
    }),
  );
});
