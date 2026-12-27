import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeProcess from "node:process";

import { FileMode } from "@alloco/contract";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { assert, describe, it, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CgroupParse from "./CgroupParse.ts";
import * as FakeHost from "./FakeHost.ts";
import * as Host from "./Host.ts";
import type { Owner } from "./HostResults.ts";
import * as LiveHost from "./LiveHost.ts";
import * as Native from "./Native.ts";
import { containerGid, containerUid, diskGid, diskUid, hostGid, hostUid } from "./Ownership.ts";
import * as PathGuard from "./PathGuard.ts";
import * as Proc from "./Proc.ts";
import * as ProgramMount from "./ProgramMount.ts";

const encoder = new TextEncoder();
const PORTS = { httpPort: 80, httpsPort: 443 };

const CPU_STAT = `usage_usec 1200345
user_usec 1000000
system_usec 200345
nr_periods 50
nr_throttled 3
throttled_usec 12000
`;

const MEMORY_EVENTS = "low 0\nhigh 0\nmax 12\noom 2\noom_kill 1\n";

const IO_STAT = `8:0 rbytes=1048576 wbytes=4096 rios=10 wios=1 dbytes=0 dios=0
259:0 rbytes=512 wbytes=2048 rios=1 wios=1 dbytes=0 dios=0
`;

const TCP = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:01BB 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1 1 0 100 0 0 10 0
   1: 0100007F:1050 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 2 1 0 100 0 0 10 0
   2: 0A000001:0050 0A000002:D431 01 00000000:00000000 00:00000000 00000000     0        0 3 1 0 100 0 0 10 0
`;

const mountLine = (id: number, mountPoint: string, fsType: string, superOptions: string) =>
  `${id} 1 8:1 / ${mountPoint} rw,relatime shared:1 - ${fsType} /dev/sda1 ${superOptions}`;

const liveHost = (root?: string) =>
  Effect.map(Layer.build(Host.layer(root === undefined ? {} : { root })), Context.get(Host.Host));

/**
 * Wraps the real `fs.read` (live ESM bindings follow `syncBuiltinESMExports`): the first read
 * starts only after a pause, as a slow disk would, and reports what it returned.
 */
const slowRead = Effect.acquireRelease(
  Effect.sync(() => {
    const nodeFS = NodeProcess.getBuiltinModule("node:fs");
    const real = nodeFS.read;
    const entered = Deferred.makeUnsafe<void>();
    const returned = Deferred.makeUnsafe<NodeJS.ErrnoException | null>();
    let calls = 0;
    const wrapped = (
      fd: number,
      buffer: NodeJS.ArrayBufferView,
      offset: number,
      length: number,
      position: number | null,
      callback: (error: NodeJS.ErrnoException | null, bytesRead: number) => void,
    ) => {
      calls += 1;
      if (calls > 1) return real(fd, buffer, offset, length, position, callback);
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

const tempDir = Effect.flatMap(FileSystem.FileSystem, (fs) =>
  fs.makeTempDirectoryScoped({ prefix: "alloco-host-" }),
);

describe("runtime/host/CgroupParse", () => {
  it("parses cpu.stat, memory.events and io.stat across devices", () => {
    assert.deepStrictEqual(CgroupParse.cpuStat(CPU_STAT), {
      usageUsec: 1_200_345,
      userUsec: 1_000_000,
      systemUsec: 200_345,
      nrPeriods: 50,
      nrThrottled: 3,
      throttledUsec: 12_000,
    });
    assert.deepStrictEqual(CgroupParse.memoryEvents(MEMORY_EVENTS), {
      low: 0,
      high: 0,
      max: 12,
      oom: 2,
      oomKill: 1,
    });
    const total = (text: string) => CgroupParse.totalIo(CgroupParse.ioStat(text), () => []);
    assert.deepStrictEqual(total(IO_STAT), { readBytes: 1_049_088, writeBytes: 6144 });
    assert.deepStrictEqual(total(""), { readBytes: 0, writeBytes: 0 });
  });

  it("reads limits, with max as no limit", () => {
    assert.strictEqual(CgroupParse.limit("536870912\n"), 536_870_912);
    assert.strictEqual(CgroupParse.limit("max\n"), "max");
    assert.strictEqual(CgroupParse.limit("0\n"), 0);
    assert.isNull(CgroupParse.limit("garbage"));
    assert.strictEqual(CgroupParse.counter("4096\n"), 4096);
    assert.deepStrictEqual(CgroupParse.controllers("cpuset cpu io memory pids\n"), [
      "cpuset",
      "cpu",
      "io",
      "memory",
      "pids",
    ]);
  });
});

describe("runtime/host/Proc", () => {
  it("finds listening ports on any address, ignoring established ones", () => {
    const ports = Proc.listeningPorts(TCP);
    assert.isTrue(ports.has(443));
    assert.isTrue(ports.has(4176));
    assert.isFalse(ports.has(80));
  });

  it("finds the mount a path lives on and whether it enforces project quotas", () => {
    const mounts = Proc.mountInfo(
      Arr.join(
        [
          mountLine(1, "/", "ext4", "rw,errors=remount-ro"),
          mountLine(2, "/srv/alloco", "xfs", "rw,attr2,inode64,prjquota"),
          mountLine(3, "/srv/alloco\\040data", "ext4", "rw,prjquota"),
        ],
        "\n",
      ),
    );
    const volumes = Proc.mountOf(mounts, "/srv/alloco/volumes");
    assert.strictEqual(volumes?.mountPoint, "/srv/alloco");
    assert.isTrue(volumes !== undefined && Proc.hasProjectQuota(volumes));
    assert.strictEqual(Proc.mountOf(mounts, "/srv/alloco data/x")?.mountPoint, "/srv/alloco data");
    const rootMount = Proc.mountOf(mounts, "/var/lib");
    assert.isFalse(rootMount !== undefined && Proc.hasProjectQuota(rootMount));
  });

  it("compares kernel releases", () => {
    assert.isTrue(Proc.kernelAtLeast("6.12.116+deb13-amd64\n", 5, 14));
    assert.isTrue(Proc.kernelAtLeast("5.14.0", 5, 14));
    assert.isFalse(Proc.kernelAtLeast("5.10.0-28-amd64", 5, 14));
    assert.isFalse(Proc.kernelAtLeast("unknown", 5, 14));
  });

  it("reads usable public IPv6 addresses and default routes from procfs", () => {
    const ifInet6 = Arr.join(
      [
        "00000000000000000000000000000001 01 80 10 80       lo",
        "fe80000000000000505400fffe123456 02 40 20 80     ens3",
        "fd0a0042000000010000000000000001 03 40 00 80  br-proj",
        "200141d0062071000100000000000024 02 80 00 80     ens3",
        "200141d0062071000100000000000025 02 80 00 40     ens3",
        "200141d0062071000100000000000026 02 80 00 08     ens3",
      ],
      "\n",
    );
    assert.deepStrictEqual(Proc.globalIpv6Addresses(ifInet6), ["2001:41d0:620:7100:100::24"]);

    const rejectOnly =
      "00000000000000000000000000000000 00 00000000000000000000000000000000 00 00000000000000000000000000000000 ffffffff 00000001 00000000 00200200 lo\n";
    const usableRoute = `${rejectOnly}00000000000000000000000000000000 00 00000000000000000000000000000000 00 fe800000000000000000000000000001 00000400 00000001 00000000 00000003 ens3\n`;
    assert.isFalse(Proc.hasIpv6DefaultRoute(rejectOnly));
    assert.isTrue(Proc.hasIpv6DefaultRoute(usableRoute));
  });
});

describe("runtime/host/Ownership", () => {
  it("gives a file on disk the container's own ids", () => {
    const uid = containerUid(1000);
    const mode = FileMode.fromStat(0o750);
    // @ts-expect-error -- a container uid becomes a file's owner through diskUid.
    const converted: Owner = { uid, gid: hostGid(1000), mode };
    const owner: Owner = { uid: diskUid(uid), gid: diskGid(containerGid(1000)), mode };
    assert.deepStrictEqual(owner, { uid: hostUid(1000), gid: hostGid(1000), mode });
    assert.deepStrictEqual(converted, owner);
  });
});

describe("runtime/host/Native", () => {
  it("preserves high-bit FS_XFLAG_HASATTR (0x80000000) without signed overflow", () => {
    const FS_XFLAG_HASATTR = 0x80_00_00_00;
    const FS_XFLAG_PROJINHERIT = 0x2_00;
    assert.strictEqual(
      Native.withProjectInherit(FS_XFLAG_HASATTR),
      (FS_XFLAG_HASATTR | FS_XFLAG_PROJINHERIT) >>> 0,
    );
    const attr = Buffer.alloc(28);
    attr.writeUInt32LE(FS_XFLAG_HASATTR, 0);
    Native.writeProjectAttr(attr, 42);
    assert.strictEqual(attr.readUInt32LE(0), 0x80_00_02_00);
    assert.strictEqual(attr.readUInt32LE(12), 42);
    assert.deepStrictEqual(Native.readProjectAttr(attr), { projectId: 42, inherit: true });
    assert.deepStrictEqual(Native.readProjectAttr(Buffer.alloc(28)), {
      projectId: 0,
      inherit: false,
    });
  });

  it.effect("rejects embedded NULs before libc can open a truncated path", () =>
    Effect.gen(function* () {
      const libc = yield* Native.load;
      assert.deepStrictEqual(libc.openDirAt(Native.AT_FDCWD, ".\0suffix"), {
        ok: false,
        errno: 22,
      });
    }),
  );

  it("names unknown errnos including EDQUOT and EXDEV", () => {
    const failure = (code: string, errno: number) =>
      Object.assign(new Error("write failed"), { code, errno });
    assert.strictEqual(LiveHost.errnoCodeOf(failure("UNKNOWN", -122)), "EDQUOT");
    assert.strictEqual(LiveHost.errnoCodeOf(failure("EXDEV", -18)), "EXDEV");
    assert.strictEqual(LiveHost.errnoCodeOf(failure("ENOSPC", -28)), "ENOSPC");
    assert.strictEqual(Native.errnoName(18), "EXDEV");
    assert.isUndefined(LiveHost.errnoCodeOf(new Error("no code")));
  });
});

layer(FakeHost.layer, { buildPerTest: true })("runtime/host/FakeHost", (it) => {
  it.effect("holds the store lock for its scope and refuses a second holder", () =>
    Effect.gen(function* () {
      const host = yield* Host.Host;
      const control = yield* FakeHost.FakeHostControl;
      const scope = yield* Scope.make();
      yield* Scope.provide(host.acquireStoreLock("/data/store.lock"), scope);
      const again = yield* host
        .acquireStoreLock("/data/store.lock")
        .pipe(Effect.scoped, Effect.flip);
      assert.strictEqual(again._tag, "LockHeld");
      yield* Scope.close(scope, Exit.void);
      const held = yield* control.heldLocks;
      assert.deepStrictEqual(held, []);

      yield* control.holdForeignLock("/data/store.lock");
      const foreign = yield* host
        .acquireStoreLock("/data/store.lock")
        .pipe(Effect.scoped, Effect.flip);
      assert.strictEqual(foreign._tag, "LockHeld");
    }),
  );

  it.effect("sets hard quotas, or refuses them when the node has none", () =>
    Effect.gen(function* () {
      const host = yield* Host.Host;
      const control = yield* FakeHost.FakeHostControl;
      const dir = "/srv/alloco/volumes/vol_1.1";
      yield* host.setVolumeQuota(dir, { projectId: 7, bytesCap: 64 * 1024 ** 2, inodesCap: 1000 });
      yield* control.setUsage(dir, { bytesUsed: 4096, inodesUsed: 3 });
      const usage = yield* host.getVolumeQuotaUsage(dir, 7);
      assert.deepStrictEqual(usage, {
        bytesUsed: 4096,
        inodesUsed: 3,
        bytesCap: 64 * 1024 ** 2,
        inodesCap: 1000,
      });

      yield* control.setQuotaUnavailable("xfs mounted noquota");
      yield* control.setProbe({
        projectQuota: { supported: false, fsType: "xfs", detail: "xfs mounted noquota" },
      });
      const refused = yield* Effect.flip(
        host.setVolumeQuota(dir, { projectId: 8, bytesCap: 1, inodesCap: 1 }),
      );
      assert.include(refused, { _tag: "QuotaUnavailable", reason: "xfs mounted noquota" });
      const probe = yield* host.probeNode({
        volumesDir: "/srv/alloco/volumes",
        gatewayPorts: PORTS,
      });
      assert.isFalse(probe.projectQuota.supported);
    }),
  );

  it.effect("reads quota records by project id, apart from the project a directory carries", () =>
    Effect.gen(function* () {
      const host = yield* Host.Host;
      const control = yield* FakeHost.FakeHostControl;
      const dir = "/srv/alloco/volumes/vol_1.1";
      yield* control.addDirectory(dir);
      yield* host.setVolumeQuota(dir, { projectId: 7, bytesCap: 1024, inodesCap: 10 });
      const tagged = yield* host.getVolumeProject(dir);
      assert.deepStrictEqual(tagged, { projectId: 7, inherit: true });

      // A directory re-created behind alloco's back: Q_GETQUOTA still answers for project 7.
      yield* control.setProjectOf(dir, undefined);
      const usage = yield* host.getVolumeQuotaUsage(dir, 7);
      assert.strictEqual(usage.bytesCap, 1024);
      const untagged = yield* host.getVolumeProject(dir);
      assert.deepStrictEqual(untagged, { projectId: 0, inherit: false });
      const missing = yield* Effect.flip(host.getVolumeProject("/srv/alloco/volumes/gone"));
      assert.strictEqual(missing._tag, "QuotaError");
    }),
  );

  it.effect("refuses symlinks on a virtual path and writes files atomically", () =>
    Effect.gen(function* () {
      const host = yield* Host.Host;
      const control = yield* FakeHost.FakeHostControl;
      yield* control.addDirectory("/v");
      yield* control.addSymlink("/v/plugins", "/etc");
      const refused = yield* Effect.flip(host.verifyNoSymlinkPath("/v", "plugins/config"));
      assert.include(refused, { _tag: "SymlinkRefused", path: "/v/plugins" });
      const created = yield* host.verifyNoSymlinkPath("/v", "world/region", {
        createMissingDirs: true,
      });
      assert.deepStrictEqual(created, { missing: [], created: ["/v/world", "/v/world/region"] });

      yield* host.writeFileAt("/v", "world/level.dat", encoder.encode("x"), {
        mode: FileMode.fromStat(0o400),
        uid: hostUid(1000),
      });
      const entry = yield* control.entry("/v/world/level.dat");
      assert.include(entry, { type: "file", mode: FileMode.fromStat(0o400), uid: hostUid(1000) });
      const throughLink = yield* Effect.flip(
        host.writeFileAt("/v", "plugins/config.yml", encoder.encode("x"), {
          mode: FileMode.fromStat(0o644),
        }),
      );
      assert.strictEqual(throughLink._tag, "SymlinkRefused");
      const streamed = yield* host.writeStreamToFile(
        "/v",
        "world/seed.tar",
        Stream.fromIterable([encoder.encode("ab"), encoder.encode("c")]),
        { mode: FileMode.fromStat(0o400), maxBytes: 3 },
      );
      assert.strictEqual(streamed, 3);
      const nested = yield* host.ensureNestedDir("/v", "world/region/r0", {
        uid: hostUid(1000),
        gid: hostGid(1000),
        mode: FileMode.fromStat(0o755),
      });
      assert.deepStrictEqual(nested, ["/v/world/region/r0"]);
      const region = yield* control.entry("/v/world/region/r0");
      assert.deepInclude(region, {
        type: "directory",
        uid: hostUid(1000),
        gid: hostGid(1000),
        mode: FileMode.fromStat(0o755),
      });
      yield* host.ensureVolumeDir("/v", {
        uid: hostUid(1000),
        gid: hostGid(1000),
        mode: FileMode.fromStat(0o750),
      });
      const volume = yield* control.entry("/v");
      assert.deepInclude(volume, {
        type: "directory",
        uid: hostUid(1000),
        gid: hostGid(1000),
        mode: FileMode.fromStat(0o750),
      });
      const leaf = yield* Effect.flip(host.verifyNoSymlinkPath("/v", "world/level.dat"));
      assert.include(leaf, { _tag: "HostFsError", detail: "not a directory" });
    }),
  );

  it.effect("lists direct children only, refusing a symlinked directory", () =>
    Effect.gen(function* () {
      const host = yield* Host.Host;
      const control = yield* FakeHost.FakeHostControl;
      yield* control.addDirectory("/v");
      yield* control.addDirectory("/v/world");
      yield* control.addFile("/v/world/a\nb", encoder.encode("abc"));
      yield* control.addFile("/v/world/deep", encoder.encode("x"));
      yield* control.addDirectory("/v/world/sub");
      yield* control.addFile("/v/world/sub/hidden", encoder.encode("x"));
      yield* control.addSymlink("/v/world/link", "/etc");
      const listed = yield* host.listDir("/v", "world", { limit: 3 });
      assert.deepStrictEqual(
        listed._tag === "listed"
          ? [Arr.map(listed.entries, (entry) => [entry.name, entry.type]), listed.truncated]
          : [],
        [
          [
            ["a\nb", "file"],
            ["deep", "file"],
            ["link", "symlink"],
          ],
          true,
        ],
      );
      const linked = yield* Effect.flip(host.listDir("/v", "world/link", { limit: 3 }));
      assert.strictEqual(linked._tag, "SymlinkRefused");
      const file = yield* host.listDir("/v", "world/deep", { limit: 3 });
      assert.strictEqual(file._tag, "notDirectory");
    }),
  );

  it.effect("stats, reads and removes through real directories only", () =>
    Effect.gen(function* () {
      const host = yield* Host.Host;
      const control = yield* FakeHost.FakeHostControl;
      yield* control.addDirectory("/v");
      yield* control.addDirectory("/v/config");
      yield* control.addFile("/v/config/server.properties", encoder.encode("motd=hi\n"), {
        uid: hostUid(1000),
        gid: hostGid(1000),
      });
      yield* control.addFile("/v/config/empty");
      yield* control.addSymlink("/v/link", "/etc");

      const info = yield* host.statPath("/v", "config/server.properties");
      assert.deepStrictEqual(Option.getOrUndefined(info), {
        type: "file",
        size: 8,
        uid: hostUid(1000),
        gid: hostGid(1000),
        mode: 0o644,
      });
      const missing = yield* host.statPath("/v", "config/missing");
      const rootInfo = yield* host.statRoot("/v");
      assert.include(Option.getOrUndefined(rootInfo), { type: "directory" });
      const emptyRel = yield* Effect.flip(host.statPath("/v", ""));
      assert.strictEqual(emptyRel._tag, "HostFsError");
      assert.isTrue(Option.isNone(missing));
      const viaLink = yield* Effect.flip(host.statPath("/v", "link/passwd"));
      assert.strictEqual(viaLink._tag, "SymlinkRefused");
      const read = yield* host.readFile("/v", "config/server.properties", { maxBytes: 64 });
      assert.strictEqual(
        new TextDecoder().decode(Option.getOrUndefined(read)?.content),
        "motd=hi\n",
      );
      const tooLarge = yield* Effect.flip(
        host.readFile("/v", "config/server.properties", { maxBytes: 4 }),
      );
      assert.strictEqual(tooLarge._tag, "FileUnreadable");

      const removals = yield* Effect.forEach(
        ["config", "config/server.properties", "config/empty", "config/empty"],
        (target) => host.removePath("/v", target),
        { concurrency: 1 },
      );
      assert.deepStrictEqual(removals, ["kept", "removed", "removed", "missing"]);
      yield* host.removeTree("/v/config");
      const gone = yield* control.entry("/v/config/server.properties");
      assert.isUndefined(gone);
      const treeLink = yield* Effect.flip(host.removeTree("/v/link"));
      assert.strictEqual(treeLink._tag, "SymlinkRefused");
    }),
  );
});

layer(Layer.mergeAll(BunFileSystem.layer, BunPath.layer), { buildPerTest: true })(
  "runtime/host/LiveHost",
  (it) => {
    it.effect("recognizes shared memory and reports a missing managed directory", () =>
      Effect.gen(function* () {
        const host = yield* liveHost();
        const shared = yield* host.inMemory("/dev/shm");
        assert.isTrue(shared);
        const proc = yield* host.inMemory("/proc");
        assert.isFalse(proc);
        const dir = yield* tempDir;
        const missing = yield* Effect.flip(host.inMemory(`${dir}/missing`));
        assert.include(missing.detail, "ENOENT");
      }).pipe(Effect.scoped),
    );
    it.effect(
      "writes atomically through the pinned parent: content, mode and owner land whole",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const host = yield* liveHost();
          const dir = yield* tempDir;
          const outside = yield* tempDir;
          const owner = yield* fs.stat(dir);
          const ids = {
            uid: hostUid(Option.getOrElse(owner.uid, () => 0)),
            gid: hostGid(Option.getOrElse(owner.gid, () => 0)),
          };
          yield* fs.makeDirectory(`${dir}/config`);
          yield* fs.writeFileString(`${dir}/config/server.properties`, "old\n");
          yield* host.writeFileAt(dir, "config/server.properties", encoder.encode("motd=hello\n"), {
            mode: FileMode.fromStat(0o640),
            ...ids,
          });
          const content = yield* fs.readFileString(`${dir}/config/server.properties`);
          assert.strictEqual(content, "motd=hello\n");
          const written = yield* fs.stat(`${dir}/config/server.properties`);
          assert.strictEqual(written.mode & 0o777, 0o640);
          const listing = yield* fs.readDirectory(`${dir}/config`);
          assert.deepStrictEqual(listing, ["server.properties"]);
          const longest = `${"é".repeat(127)}x`;
          yield* host.writeFileAt(dir, `config/${longest}`, encoder.encode("long"), {
            mode: FileMode.fromStat(0o644),
            ...ids,
          });
          const long = yield* fs.readFileString(`${dir}/config/${longest}`);
          assert.strictEqual(long, "long");
          yield* fs.remove(`${dir}/config/${longest}`);

          // A create lands only on a free name: an entry there, even a dangling symlink, stays as is.
          const create = { mode: FileMode.fromStat(0o644), ...ids };
          yield* host.createFileAt(dir, "config/fresh.yml", encoder.encode("new"), create);
          const fresh = yield* fs.readFileString(`${dir}/config/fresh.yml`);
          assert.strictEqual(fresh, "new");
          const taken = yield* Effect.flip(
            host.createFileAt(dir, "config/server.properties", new Uint8Array(), create),
          );
          assert.deepInclude(taken, { _tag: "FileExists" });
          const kept = yield* fs.readFileString(`${dir}/config/server.properties`);
          assert.strictEqual(kept, "motd=hello\n");
          yield* fs.symlink(`${outside}/elsewhere`, `${dir}/config/dangling`);
          const dangling = yield* Effect.flip(
            host.createFileAt(dir, "config/dangling", encoder.encode("x"), create),
          );
          assert.deepInclude(dangling, { _tag: "FileExists" });
          const followed = yield* fs.exists(`${outside}/elsewhere`);
          assert.isFalse(followed);
          const after = yield* fs.readDirectory(`${dir}/config`);
          assert.deepStrictEqual(after.toSorted(), ["dangling", "fresh.yml", "server.properties"]);
          yield* fs.remove(`${dir}/config/fresh.yml`);
          yield* fs.remove(`${dir}/config/dangling`);

          const missingParent = yield* Effect.flip(
            host.writeFileAt(dir, "nope/file", encoder.encode("x"), {
              mode: FileMode.fromStat(0o644),
            }),
          );
          assert.include(missingParent, { _tag: "HostFsError", detail: "no parent directory" });

          // A symlinked parent is refused; a symlink at the leaf is replaced, never written through.
          yield* fs.writeFileString(`${outside}/secret`, "untouched");
          yield* fs.symlink(outside, `${dir}/link`);
          const viaParent = yield* Effect.flip(
            host.writeFileAt(dir, "link/secret", encoder.encode("x"), {
              mode: FileMode.fromStat(0o644),
            }),
          );
          assert.strictEqual(viaParent._tag, "SymlinkRefused");
          yield* fs.symlink(`${outside}/secret`, `${dir}/config/leaf`);
          yield* host.writeFileAt(dir, "config/leaf", encoder.encode("mine"), {
            mode: FileMode.fromStat(0o644),
          });
          const leaf = yield* fs.readLink(`${dir}/config/leaf`).pipe(Effect.flip);
          assert.strictEqual(leaf._tag, "PlatformError");
          const secret = yield* fs.readFileString(`${outside}/secret`);
          assert.strictEqual(secret, "untouched");
        }),
    );

    it.effect("streams into a file chunk by chunk and stops reading at the byte cap", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const host = yield* liveHost();
        const dir = yield* tempDir;
        const chunk = new Uint8Array(1024).fill(7);
        const written = yield* host.writeStreamToFile(
          dir,
          "seed.tar",
          Stream.fromIterable(Arr.makeBy(8, () => chunk)),
          { mode: FileMode.fromStat(0o400), maxBytes: 8 * 1024 },
        );
        assert.strictEqual(written, 8 * 1024);
        const landed = yield* fs.stat(`${dir}/seed.tar`);
        assert.strictEqual(Number(landed.size), 8 * 1024);
        assert.strictEqual(landed.mode & 0o777, 0o400);

        let pulled = 0;
        const endless = Stream.repeat(Stream.succeed(chunk), Schedule.forever).pipe(
          Stream.tap(() =>
            Effect.sync(() => {
              pulled += 1;
            }),
          ),
        );
        const capped = yield* Effect.flip(
          host.writeStreamToFile(dir, "big.tar", endless, {
            mode: FileMode.fromStat(0o400),
            maxBytes: 4 * 1024,
          }),
        );
        assert.include(capped, { _tag: "HostFsError", detail: "larger than 4096 bytes" });
        assert.strictEqual(pulled, 5);
        const left = yield* fs.readDirectory(dir);
        assert.deepStrictEqual(left, ["seed.tar"]);
      }),
    );

    it.effect("fills a deep write's temporary at the root, where every leftover sweep looks", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const host = yield* liveHost();
        const dir = yield* tempDir;
        yield* fs.makeDirectory(`${dir}/world/region`, { recursive: true });
        const half = yield* Deferred.make<void>();
        const rest = yield* Deferred.make<void>();
        const chunk = new Uint8Array(1024).fill(1);
        const body = Stream.succeed(chunk).pipe(
          Stream.concat(
            Stream.fromEffectDrain(
              Deferred.succeed(half, undefined).pipe(Effect.andThen(Deferred.await(rest))),
            ),
          ),
          Stream.concat(Stream.succeed(chunk)),
        );
        const writing = yield* Effect.forkChild(
          host.writeStreamToFile(dir, "world/region/r.0.0.mca", body, {
            mode: FileMode.fromStat(0o644),
            maxBytes: 4096,
          }),
        );
        yield* Deferred.await(half);
        const atRoot = yield* fs.readDirectory(dir);
        const deep = yield* fs.readDirectory(`${dir}/world/region`);
        assert.deepStrictEqual(deep, [], "the temporary is beside its target");
        assert.isTrue(
          Arr.some(atRoot, (name) => /^\.alloco-.+\.tmp$/u.test(name)),
          `no temporary at the root: ${Arr.join(atRoot, ", ")}`,
        );
        yield* Deferred.succeed(rest, undefined);
        const written = yield* Fiber.join(writing);
        assert.strictEqual(written, 2048);
        yield* host.createFileAt(dir, "world/region/new.txt", encoder.encode("x"), {
          mode: FileMode.fromStat(0o644),
        });
        const landed = yield* fs.readDirectory(`${dir}/world/region`);
        assert.deepStrictEqual(Arr.sort(landed, Order.String), ["new.txt", "r.0.0.mca"]);
        const root = yield* fs.readDirectory(dir);
        assert.deepStrictEqual(root, ["world"]);
      }),
    );

    it.effect("creates nested directories through pinned handles, owning only what it made", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const host = yield* liveHost();
        const dir = yield* tempDir;
        const outside = yield* tempDir;
        const owner = yield* fs.stat(dir);
        const ids = {
          uid: hostUid(Option.getOrElse(owner.uid, () => 0)),
          gid: hostGid(Option.getOrElse(owner.gid, () => 0)),
        };
        yield* fs.makeDirectory(`${dir}/world`);
        yield* fs.chmod(`${dir}/world`, 0o750);
        const created = yield* host.ensureNestedDir(dir, "world/region/r0", {
          ...ids,
          mode: FileMode.fromStat(0o705),
        });
        assert.deepStrictEqual(created, [`${dir}/world/region`, `${dir}/world/region/r0`]);
        const made = yield* fs.stat(`${dir}/world/region/r0`);
        assert.strictEqual(made.mode & 0o777, 0o705);
        const kept = yield* fs.stat(`${dir}/world`);
        assert.strictEqual(kept.mode & 0o777, 0o750);
        const again = yield* host.ensureNestedDir(dir, "world/region/r0", {
          ...ids,
          mode: FileMode.fromStat(0o705),
        });
        assert.deepStrictEqual(again, []);

        yield* fs.symlink(outside, `${dir}/plugins`);
        const symlink = yield* Effect.flip(
          host.ensureNestedDir(dir, "plugins/x", { ...ids, mode: FileMode.fromStat(0o755) }),
        );
        assert.strictEqual(symlink._tag, "SymlinkRefused");
        const escaped = yield* fs.readDirectory(outside);
        assert.deepStrictEqual(escaped, []);
        yield* fs.writeFileString(`${dir}/server.jar`, "");
        const file = yield* Effect.flip(
          host.ensureNestedDir(dir, "server.jar", { ...ids, mode: FileMode.fromStat(0o755) }),
        );
        assert.include(file, { _tag: "HostFsError", detail: "not a directory" });
      }),
    );

    it.effect(
      "removes a tree through pinned handles, unlinking a symlink inside, never its target",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const host = yield* liveHost();
          const dir = yield* tempDir;
          const outside = yield* tempDir;
          yield* fs.writeFileString(`${outside}/keep`, "x");
          yield* fs.makeDirectory(`${outside}/inner`);
          yield* fs.makeDirectory(`${dir}/tree/a/b`, { recursive: true });
          yield* fs.writeFileString(`${dir}/tree/a/b/deep`, "deep");
          yield* fs.writeFileString(`${dir}/tree/top`, "top");
          yield* fs.makeDirectory(`${dir}/tree/private`);
          yield* fs.writeFileString(`${dir}/tree/private/file`, "x");
          yield* fs.symlink(outside, `${dir}/tree/a/escape`);
          yield* fs.symlink(`${outside}/keep`, `${dir}/tree/file-link`);

          yield* host.removeTree(`${dir}/tree`);
          const treeLeft = yield* fs.exists(`${dir}/tree`);
          assert.isFalse(treeLeft);
          const outsideLeft = yield* fs.readDirectory(outside);
          assert.deepStrictEqual(Arr.sort(outsideLeft, Order.String), ["inner", "keep"]);
          yield* host.removeTree(`${dir}/tree`);
          yield* host.removeTree(`${dir}/never/there`);

          yield* fs.writeFileString(`${dir}/single`, "x");
          yield* host.removeTree(`${dir}/single`);
          const single = yield* fs.exists(`${dir}/single`);
          assert.isFalse(single);
        }),
    );

    it.effect("removes a tree below a pinned root, refusing a symlink anywhere on the way", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const host = yield* liveHost();
        const root = yield* tempDir;
        const outside = yield* tempDir;
        yield* fs.makeDirectory(`${outside}/world`);
        yield* fs.writeFileString(`${outside}/world/level.dat`, "outside");
        yield* fs.makeDirectory(`${root}/data/world/region`, { recursive: true });
        yield* fs.writeFileString(`${root}/data/world/region/r.0.0.mca`, "x");
        yield* fs.symlink(outside, `${root}/data/world/escape`);
        yield* fs.writeFileString(`${root}/data/keep`, "keep");

        const removed = yield* host.removeTreeAt(root, "data/world");
        assert.strictEqual(removed, "removed");
        const worldLeft = yield* fs.exists(`${root}/data/world`);
        assert.isFalse(worldLeft);
        const kept = yield* fs.exists(`${root}/data/keep`);
        assert.isTrue(kept);
        const again = yield* host.removeTreeAt(root, "data/world");
        assert.strictEqual(again, "missing");

        yield* fs.symlink(outside, `${root}/data/swapped`);
        const viaAncestor = yield* Effect.flip(host.removeTreeAt(root, "data/swapped/world"));
        assert.strictEqual(viaAncestor._tag, "SymlinkRefused");
        const atLeaf = yield* Effect.flip(host.removeTreeAt(root, "data/swapped"));
        assert.strictEqual(atLeaf._tag, "SymlinkRefused");
        const escape = yield* Effect.flip(host.removeTreeAt(root, "../outside"));
        assert.strictEqual(escape._tag, "HostFsError");
        const absolute = yield* Effect.flip(host.removeTreeAt(root, `${outside}/world`));
        assert.strictEqual(absolute._tag, "HostFsError");
        const whole = yield* Effect.flip(host.removeTreeAt(root, ""));
        assert.strictEqual(whole._tag, "HostFsError");
        const outsideLeft = yield* fs.readFileString(`${outside}/world/level.dat`);
        assert.strictEqual(outsideLeft, "outside");
      }),
    );

    it.effect("reads exactly up to the cap and refuses one byte more", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const host = yield* liveHost();
        const dir = yield* tempDir;
        yield* fs.writeFile(`${dir}/exact`, new Uint8Array(200_000).fill(1));
        yield* fs.writeFile(`${dir}/over`, new Uint8Array(200_001).fill(1));
        const exact = yield* host.readFile(dir, "exact", { maxBytes: 200_000 });
        assert.strictEqual(Option.getOrUndefined(exact)?.content.length, 200_000);
        const over = yield* Effect.flip(host.readFile(dir, "over", { maxBytes: 200_000 }));
        assert.include(over, { _tag: "FileUnreadable", reason: "larger than 200000 bytes" });
        yield* fs.makeDirectory(`${dir}/folder`);
        const folder = yield* Effect.flip(host.readFile(dir, "folder", { maxBytes: 10 }));
        assert.include(folder, { _tag: "FileUnreadable", reason: "not a regular file" });
        yield* Effect.sync(() => NodeChildProcess.execFileSync("mkfifo", [`${dir}/pipe`]));
        const pipe = yield* Effect.flip(host.readFile(dir, "pipe", { maxBytes: 10 }));
        assert.include(pipe, { _tag: "FileUnreadable", reason: "not a regular file" });
      }),
    );

    it.effect("streams a regular file of exactly its expected size, refusing symlinks", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const host = yield* liveHost();
        const dir = yield* tempDir;
        const outside = yield* tempDir;
        const bytes = new Uint8Array(200_000).map((_, index) => index % 251);
        yield* fs.makeDirectory(`${dir}/scratch`);
        yield* fs.writeFile(`${dir}/scratch/image.tar`, bytes);
        yield* fs.writeFile(`${outside}/image.tar`, bytes);
        const read = (relPath: string, size: number) =>
          host.streamFile(dir, relPath, { size }).pipe(Stream.runCollect, Effect.flip);
        const streamed = yield* host
          .streamFile(dir, "scratch/image.tar", { size: bytes.length })
          .pipe(Stream.runCollect);
        assert.deepStrictEqual(Buffer.concat(streamed), Buffer.from(bytes));
        assert.isAbove(streamed.length, 2, "read in chunks, never held whole");
        const resized = yield* read("scratch/image.tar", bytes.length - 1);
        assert.include(resized, {
          _tag: "FileUnreadable",
          reason: `holds ${bytes.length} bytes, not ${bytes.length - 1}`,
        });
        // Grown since it was measured: only what was measured is sent, when asked.
        const cut = (size: number) =>
          host.streamFile(dir, "scratch/image.tar", { size, grown: "cut" }).pipe(Stream.runCollect);
        const head = yield* cut(100_000);
        assert.deepStrictEqual(Buffer.concat(head), Buffer.from(bytes.subarray(0, 100_000)));
        const whole = yield* cut(bytes.length);
        assert.deepStrictEqual(Buffer.concat(whole), Buffer.from(bytes));
        const shrank = yield* Effect.flip(cut(bytes.length + 1));
        assert.include(shrank, {
          _tag: "FileUnreadable",
          reason: `holds ${bytes.length} bytes, not ${bytes.length + 1}`,
        });
        // A range, as a player seeking asks for: across chunk boundaries, and up to the end.
        const ranged = (offset: number, length: number) =>
          host
            .streamFile(dir, "scratch/image.tar", { size: bytes.length, range: { offset, length } })
            .pipe(
              Stream.runCollect,
              Effect.map((chunks) => Buffer.concat(chunks)),
            );
        const middle = yield* ranged(65_000, 70_000);
        assert.deepStrictEqual(middle, Buffer.from(bytes.subarray(65_000, 135_000)));
        const tail = yield* ranged(bytes.length - 10, 10);
        assert.deepStrictEqual(tail, Buffer.from(bytes.subarray(bytes.length - 10)));
        const missing = yield* read("scratch/gone.tar", 1);
        assert.include(missing, {
          _tag: "FileUnreadable",
          reason: "missing",
        });
        const folder = yield* read("scratch", 4096);
        assert.include(folder, {
          _tag: "FileUnreadable",
          reason: "not a regular file",
        });
        yield* fs.symlink(`${outside}/image.tar`, `${dir}/scratch/link.tar`);
        yield* fs.symlink(outside, `${dir}/swapped`);
        assert.strictEqual((yield* read("scratch/link.tar", bytes.length))._tag, "SymlinkRefused");
        assert.strictEqual((yield* read("swapped/image.tar", bytes.length))._tag, "SymlinkRefused");
      }),
    );

    it.effect("fails a range read when the file shrinks under it, never sending short", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const host = yield* liveHost();
        const dir = yield* tempDir;
        const size = 300 * 1024;
        yield* fs.writeFile(`${dir}/latest.log`, new Uint8Array(size).fill(0x61));
        const sent: Array<number> = [];
        const failed = yield* host
          .streamFile(dir, "latest.log", {
            size,
            grown: "cut",
            range: { offset: 100 * 1024, length: 200 * 1024 },
          })
          .pipe(
            // Rotated away once the first chunk is out, as a log truncated in place is.
            Stream.tap((chunk) =>
              Effect.sync(() => {
                if (sent.push(chunk.length) === 1) NodeFS.truncateSync(`${dir}/latest.log`, 0);
              }),
            ),
            Stream.runDrain,
            Effect.flip,
          );
        assert.include(failed, {
          _tag: "FileUnreadable",
          reason: "changed size while it was read",
        });
        assert.deepStrictEqual(sent, [64 * 1024]);
        // A file that grew is cut where it was measured, range or not.
        yield* fs.writeFile(`${dir}/latest.log`, new Uint8Array(size + 10).fill(0x62));
        const grown = yield* host
          .streamFile(dir, "latest.log", {
            size,
            grown: "cut",
            range: { offset: size - 4, length: 4 },
          })
          .pipe(
            Stream.runCollect,
            Effect.map((chunks) => Buffer.concat(chunks)),
          );
        assert.strictEqual(grown.toString(), "bbbb");
      }),
    );

    it.effect("keeps a file open until a read already started returns, when the stream stops", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const host = yield* liveHost();
        const dir = yield* tempDir;
        yield* fs.writeFile(`${dir}/clip.webm`, new Uint8Array(4096).fill(7));
        const read = yield* slowRead;
        const fiber = yield* host
          .streamFile(dir, "clip.webm", { size: 4096 })
          .pipe(Stream.runDrain, Effect.forkChild);
        yield* Deferred.await(read.entered);
        // A seek drops the old response: the read under way must not outlive its descriptor.
        yield* Fiber.interrupt(fiber);
        const error = yield* Deferred.await(read.returned);
        assert.isNull(error, `read returned ${error?.code ?? ""}`);
      }).pipe(Effect.scoped),
    );

    it.effect("counts a sparse file at its blocks, and shows a walker its full size", () =>
      Effect.gen(function* () {
        const host = yield* liveHost();
        const dir = yield* tempDir;
        yield* Effect.sync(() => {
          const fd = NodeFS.openSync(`${dir}/region.mca`, "w");
          NodeFS.writeSync(fd, new Uint8Array(4096), 0, 4096, 8 * 1024 * 1024);
          NodeFS.ftruncateSync(fd, 16 * 1024 * 1024);
          NodeFS.closeSync(fd);
        });
        const sizes: Array<number> = [];
        const walked = yield* host.walkTree(dir, (_path, entry) => {
          if (entry.type === "file") sizes.push(entry.size);
        });
        assert.isBelow(walked.bytesUsed, 1024 * 1024);
        assert.deepStrictEqual(sizes, [16 * 1024 * 1024]);
      }),
    );

    it.effect(
      "walks usage with lstat only, never following symlinks, cached on the test clock",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const host = yield* liveHost();
          const dir = yield* tempDir;
          const outside = yield* tempDir;
          yield* fs.writeFile(`${outside}/huge`, new Uint8Array(1024 * 1024));
          yield* fs.makeDirectory(`${dir}/world`);
          yield* fs.writeFile(`${dir}/world/level.dat`, new Uint8Array(8192));
          yield* fs.symlink(outside, `${dir}/escape`);
          yield* fs.symlink(`${outside}/huge`, `${dir}/huge-link`);

          const first = yield* host.walkDiskUsage(dir, { maxAgeMs: 30_000 });
          assert.strictEqual(first.inodesUsed, 5);
          assert.isAtLeast(first.bytesUsed, 8192);
          assert.isBelow(first.bytesUsed, 1024 * 1024);
          assert.strictEqual(first.measuredAt, 0);

          yield* fs.writeFile(`${dir}/world/more.dat`, new Uint8Array(65_536));
          const cached = yield* host.walkDiskUsage(dir, { maxAgeMs: 30_000 });
          assert.deepStrictEqual(cached, first);
          yield* TestClock.adjust("30 seconds");
          const aged = yield* host.walkDiskUsage(dir, { maxAgeMs: 30_000 });
          assert.strictEqual(aged.inodesUsed, 6);
          assert.strictEqual(aged.measuredAt, 30_000);
          yield* fs.remove(`${dir}/world/more.dat`);
          yield* host.invalidateDiskUsageCache(dir);
          const fresh = yield* host.walkDiskUsage(dir, { maxAgeMs: 30_000 });
          assert.strictEqual(fresh.inodesUsed, 5);
        }),
    );

    /** Walks a tree holding a directory locked to mode 000, unlocked as the test ends. */
    const walkLocked = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const host = yield* liveHost();
      const dir = yield* tempDir;
      const locked = `${dir}/locked`;
      yield* fs.makeDirectory(`${locked}/inner`, { recursive: true });
      yield* Effect.acquireRelease(fs.chmod(locked, 0o000), () =>
        Effect.ignore(fs.chmod(locked, 0o700)),
      );
      return yield* host.walkDiskUsage(dir, { maxAgeMs: 30_000 });
    });

    it.effect(
      "fails a walk on a directory it may not open, rather than caching an undercount (unprivileged: root opens any)",
      () =>
        Effect.gen(function* () {
          const refused = yield* Effect.flip(walkLocked);
          assert.include(refused, { _tag: "HostFsError", operation: "walk" });
        }),
      { tags: ["unprivileged"] },
    );

    it.effect(
      "walks into a directory locked to mode 000 as root, as the node runs",
      () =>
        Effect.gen(function* () {
          const usage = yield* walkLocked;
          assert.strictEqual(usage.inodesUsed, 3);
        }),
      { tags: ["root"] },
    );

    it.effect(
      "lets programs run from a directory of a noexec mount, keeping its files, once",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const host = yield* liveHost();
          const sh = (script: string) =>
            Effect.sync(() => NodeChildProcess.execFileSync("sh", ["-euc", script]).toString());
          const base = yield* tempDir;
          yield* Effect.acquireRelease(
            sh(`mount -t tmpfs -o noexec,nosuid,nodev tmpfs ${base}`),
            () => sh(`umount ${base}/managed 2>/dev/null || true; umount ${base}`),
          );
          const dir = `${base}/managed`;
          const program = `${dir}/unt_1/run`;
          yield* fs.makeDirectory(`${dir}/unt_1`, { recursive: true });
          yield* sh(`printf '#!/bin/sh\necho ran' > ${program}; chmod 500 ${program}`);
          const refused = yield* Effect.exit(sh(program));
          assert.isTrue(Exit.isFailure(refused), "noexec");

          yield* host.allowPrograms(dir);
          const ran = yield* sh(program);
          assert.strictEqual(ran, "ran\n");
          const mounts = sh(`grep -F ' ${base}/' /proc/self/mountinfo`);
          const made = yield* mounts;
          assert.match(made, /nosuid,nodev/u);
          assert.lengthOf(made.trim().split("\n"), 1, "only over the directory");
          const memory = yield* host.inMemory(dir);
          assert.isTrue(memory);

          yield* host.allowPrograms(dir);
          const again = yield* mounts;
          assert.strictEqual(again, made);

          yield* sh(`umount ${dir}`);
          const covered = yield* fs.readDirectory(dir);
          assert.deepStrictEqual(covered, [], "no secret is left below the mount");
        }).pipe(Effect.scoped),
      { tags: ["root"] },
    );

    it.effect(
      "undoes a mount for programs that alloco itself does not see",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const dir = yield* tempDir;
          yield* fs.writeFileString(`${dir}/kept`, "kept");
          const isolated = yield* Effect.acquireRelease(
            Effect.sync(() =>
              NodeChildProcess.spawn("unshare", [
                "--mount",
                "--propagation=private",
                "sleep",
                "60",
              ]),
            ),
            (child) => Effect.sync(() => child.kill()),
          );
          const pid = String(isolated.pid);
          yield* Effect.sync(() =>
            NodeChildProcess.execFileSync("timeout", [
              "10",
              "sh",
              "-c",
              `until [ "$(cat /proc/${pid}/comm)" = sleep ]; do sleep 0.05; done`,
            ]),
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
          const staged = yield* fs.exists(`${dir}.next`);
          assert.isFalse(staged, "no copy of a secret is left beside");
          const mounts = yield* fs.readFileString("/proc/1/mountinfo");
          assert.notInclude(mounts, dir);
          const kept = yield* fs.readFileString(`${dir}/kept`);
          assert.strictEqual(kept, "kept");
        }).pipe(Effect.scoped),
      { tags: ["root"] },
    );

    it.effect("refuses a symlink at a read's last component, whatever it points to", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const host = yield* liveHost();
        const dir = yield* tempDir;
        const sibling = yield* tempDir;
        yield* fs.writeFileString(`${sibling}/sample.txt`, "fixture data");
        yield* fs.symlink(`${sibling}/sample.txt`, `${dir}/leaf`);
        const refused = yield* Effect.flip(host.readFile(dir, "leaf", { maxBytes: 64 }));
        assert.strictEqual(refused._tag, "SymlinkRefused");
      }),
    );

    it.effect(
      "gives a written file the group asked for, not the owner's uid as a group",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const host = yield* liveHost();
          const dir = yield* tempDir;
          yield* host.writeFileAt(dir, "shared.txt", encoder.encode("group"), {
            mode: FileMode.fromStat(0o660),
            uid: hostUid(1000),
            gid: hostGid(4242),
          });
          const written = yield* fs.stat(`${dir}/shared.txt`);
          assert.deepStrictEqual(
            [written.uid, written.gid],
            [Option.some(1000), Option.some(4242)],
          );
        }),
      { tags: ["root"] },
    );

    it.effect("stats, reads and removes anchored to pinned directories", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const host = yield* liveHost();
        const dir = yield* tempDir;
        const outside = yield* tempDir;
        yield* fs.makeDirectory(`${dir}/config`);
        yield* fs.writeFileString(`${dir}/config/server.properties`, "motd=hi\n");
        yield* fs.writeFileString(`${dir}/config/empty`, "");
        yield* fs.makeDirectory(`${dir}/mount`);
        yield* fs.symlink(outside, `${dir}/link`);
        yield* fs.writeFileString(`${outside}/secret`, "x");

        const info = yield* host.statPath(dir, "config/server.properties");
        assert.include(Option.getOrUndefined(info), { type: "file", size: 8 });
        const missing = yield* host.statPath(dir, "nope/deeper");
        assert.isTrue(Option.isNone(missing));
        const viaLink = yield* Effect.flip(host.readFile(dir, "link/secret", { maxBytes: 64 }));
        assert.strictEqual(viaLink._tag, "SymlinkRefused");
        const lastLink = yield* Effect.flip(host.statPath(dir, "link"));
        assert.strictEqual(lastLink._tag, "SymlinkRefused");
        const root = yield* host.statRoot(dir);
        assert.include(Option.getOrUndefined(root), { type: "directory" });
        const noEntry = yield* Effect.flip(host.statPath(dir, ""));
        assert.strictEqual(noEntry._tag, "HostFsError");
        const linkedRoot = yield* Effect.flip(host.statRoot(`${dir}/link`));
        assert.strictEqual(linkedRoot._tag, "SymlinkRefused");
        const goneRoot = yield* host.statRoot(`${dir}/gone`);
        assert.isTrue(Option.isNone(goneRoot));
        const read = yield* host.readFile(dir, "config/server.properties", { maxBytes: 64 });
        assert.strictEqual(
          new TextDecoder().decode(Option.getOrUndefined(read)?.content),
          "motd=hi\n",
        );

        const removals = yield* Effect.forEach(
          ["config", "config/server.properties", "config/empty", "mount"],
          (target) => host.removePath(dir, target),
          { concurrency: 1 },
        );
        assert.deepStrictEqual(removals, ["kept", "removed", "removed", "removed"]);
        yield* host.removeTree(`${dir}/config`);
        const configLeft = yield* fs.exists(`${dir}/config`);
        assert.isFalse(configLeft);
        const treeLink = yield* Effect.flip(host.removeTree(`${dir}/link`));
        assert.strictEqual(treeLink._tag, "SymlinkRefused");
        const outsideKept = yield* fs.exists(`${outside}/secret`);
        assert.isTrue(outsideKept);
      }),
    );

    it.effect(
      "lists a pinned directory in name order, naming symlinks and odd names exactly, never a name that is not UTF-8",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const host = yield* liveHost();
          const dir = yield* tempDir;
          const outside = yield* tempDir;
          yield* fs.makeDirectory(`${dir}/world/region`, { recursive: true });
          yield* fs.writeFileString(`${dir}/world/level.dat`, "twelve bytes");
          yield* fs.writeFileString(`${dir}/world/two\nlines`, "x");
          yield* fs.chmod(`${dir}/world/level.dat`, 0o640);
          yield* fs.symlink(outside, `${dir}/world/escape`);
          yield* fs.symlink(outside, `${dir}/link`);
          yield* fs.writeFileString(`${dir}/world/caf\uFFFD.dat`, "x");
          yield* Effect.sync(() =>
            NodeFS.writeFileSync(
              Buffer.concat([Buffer.from(`${dir}/world/`), Buffer.from("caf\xE9.dat", "latin1")]),
              "x",
            ),
          );

          const listed = yield* host.listDir(dir, "world", { limit: 10 });
          assert.strictEqual(listed._tag, "listed");
          const entries = listed._tag === "listed" ? listed.entries : [];
          assert.deepStrictEqual(
            Arr.map(entries, (entry) => [entry.name, entry.type]),
            [
              ["caf\uFFFD.dat", "file"],
              ["escape", "symlink"],
              ["level.dat", "file"],
              ["region", "directory"],
              ["two\nlines", "file"],
            ],
          );
          const level = entries[2];
          assert.strictEqual(level?.size, 12);
          assert.strictEqual(level?.mode, FileMode.fromStat(0o640));
          assert.isAbove(level?.modifiedAt ?? 0, 1_600_000_000);

          const capped = yield* host.listDir(dir, "world", { limit: 2 });
          assert.deepStrictEqual(
            capped._tag === "listed"
              ? [Arr.map(capped.entries, (entry) => entry.name), capped.truncated]
              : [],
            [["caf\uFFFD.dat", "escape"], true],
          );
          const root = yield* host.listDir(dir, "", { limit: 10 });
          assert.strictEqual(root._tag === "listed" ? root.entries.length : 0, 2);
          const outcomes = yield* Effect.forEach(
            ["nope", "nope/deeper", "world/level.dat", "world/level.dat/below"],
            (relPath) =>
              Effect.map(host.listDir(dir, relPath, { limit: 10 }), (found) => found._tag),
            { concurrency: 1 },
          );
          assert.deepStrictEqual(outcomes, ["missing", "missing", "notDirectory", "notDirectory"]);
          const refusals = yield* Effect.forEach(
            ["link", "link/anything", "world/escape"],
            (relPath) =>
              Effect.map(
                Effect.flip(host.listDir(dir, relPath, { limit: 10 })),
                (error) => error._tag,
              ),
            { concurrency: 1 },
          );
          assert.deepStrictEqual(refusals, ["SymlinkRefused", "SymlinkRefused", "SymlinkRefused"]);
          const escaped = yield* Effect.flip(host.listDir(dir, "../etc", { limit: 10 }));
          assert.strictEqual(escaped._tag, "HostFsError");
        }),
    );

    it.effect("answers a listed entry with an impossible mode as a host failure", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* tempDir;
        const info = yield* fs.lstat(dir);
        const bad = yield* Effect.flip(
          LiveHost.entryOf("odd", { ...info, mode: 2 ** 40 }, `${dir}/odd`),
        );
        assert.strictEqual(bad._tag, "HostFsError");
        assert.include(bad.detail, "not a stat mode");
        const good = yield* LiveHost.entryOf("dir", info, dir);
        assert.strictEqual(good.type, "directory");
      }),
    );

    it.effect("counts a hard-linked file once, and owns volume dirs only through no symlink", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const host = yield* liveHost();
        const dir = yield* tempDir;
        const outside = yield* tempDir;
        yield* fs.writeFile(`${dir}/level.dat`, new Uint8Array(8192));
        yield* fs.link(`${dir}/level.dat`, `${dir}/level.bak`);
        const usage = yield* host.walkDiskUsage(dir, { maxAgeMs: 0 });
        assert.strictEqual(usage.inodesUsed, 2, "the root and one inode behind two names");

        const uid = hostUid(process.getuid?.() ?? 0);
        const gid = hostGid(process.getgid?.() ?? 0);
        yield* host.ensureVolumeDir(`${dir}/vol`, { uid, gid, mode: FileMode.fromStat(0o750) });
        const made = yield* fs.stat(`${dir}/vol`);
        assert.strictEqual(made.mode & 0o777, 0o750);
        yield* fs.symlink(outside, `${dir}/swapped`);
        const refused = yield* Effect.flip(
          host.ensureVolumeDir(`${dir}/swapped`, { uid, gid, mode: FileMode.fromStat(0o555) }),
        );
        assert.strictEqual(refused._tag, "SymlinkRefused");
        const untouched = yield* fs.stat(outside);
        assert.notStrictEqual(untouched.mode & 0o777, 0o555);
      }),
    );

    it.effect("refuses symlinks, files as directories and escapes on a real path", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const host = yield* liveHost();
        const dir = yield* tempDir;
        const outside = yield* tempDir;
        yield* fs.makeDirectory(`${dir}/plugins`);
        yield* fs.symlink(outside, `${dir}/plugins/data`);
        yield* fs.writeFileString(`${dir}/server.jar`, "");

        const symlink = yield* Effect.flip(
          host.verifyNoSymlinkPath(dir, "plugins/data/config.yml"),
        );
        assert.include(symlink, { _tag: "SymlinkRefused", path: `${dir}/plugins/data` });
        const lastSymlink = yield* Effect.flip(host.verifyNoSymlinkPath(dir, "plugins/data"));
        assert.strictEqual(lastSymlink._tag, "SymlinkRefused");
        const file = yield* Effect.flip(host.verifyNoSymlinkPath(dir, "server.jar/inner"));
        assert.include(file, { _tag: "HostFsError", detail: "not a directory" });
        const parent = yield* Effect.flip(host.verifyNoSymlinkPath(dir, "plugins/../../etc"));
        assert.include(parent, { _tag: "HostFsError", detail: "escapes its root" });
        const absolute = yield* Effect.flip(host.verifyNoSymlinkPath(dir, "/etc/passwd"));
        assert.include(absolute, { _tag: "HostFsError", detail: "escapes its root" });
        const truncated = yield* Effect.flip(host.verifyNoSymlinkPath(dir, "plugins\0/../../etc"));
        assert.include(truncated, { _tag: "HostFsError", detail: "holds a NUL byte" });
        assert.include(truncated.path, "plugins\\0");
        const nulRoot = yield* Effect.flip(host.statPath(`${dir}\0`, "server.jar"));
        assert.include(nulRoot, { _tag: "HostFsError", detail: "holds a NUL byte" });

        // A path is directories all the way: a regular file at its end is refused too.
        const leaf = yield* Effect.flip(host.verifyNoSymlinkPath(dir, "server.jar"));
        assert.include(leaf, { _tag: "HostFsError", detail: "not a directory" });

        const missing = yield* host.verifyNoSymlinkPath(dir, "server.properties");
        assert.deepStrictEqual(missing, { missing: [`${dir}/server.properties`], created: [] });
        const nested = yield* host.verifyNoSymlinkPath(dir, "world/nether", {
          createMissingDirs: true,
          dirMode: FileMode.fromStat(0o750),
        });
        assert.deepStrictEqual(nested.created, [`${dir}/world`, `${dir}/world/nether`]);
        const made = yield* fs.stat(`${dir}/world/nether`);
        assert.strictEqual(made.type, "Directory");

        // Root itself must also be a real directory, never a symlink.
        yield* fs.symlink(outside, `${dir}/sym-root`);
        const badRoot = yield* Effect.flip(host.verifyNoSymlinkPath(`${dir}/sym-root`, "sub"));
        assert.include(badRoot, { _tag: "SymlinkRefused", path: `${dir}/sym-root` });
      }),
    );

    it.effect("stays anchored to pinned directory fds under a concurrent symlink swap race", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* tempDir;
        const outside = yield* tempDir;
        yield* fs.makeDirectory(`${dir}/a`);
        const libc = yield* Native.load.pipe(Effect.orDie);

        // Simulate an attacker swapping `dir/a` for a symlink to `outside` right after `a` is opened.
        let swapped = false;
        const verify = PathGuard.verify<Native.DirFd, Error>({
          openRoot: (target) => {
            const opened = libc.openDirAt(Native.AT_FDCWD, target);
            return Effect.succeed(
              opened.ok ? { _tag: "directory", dir: opened.value } : { _tag: "other" },
            );
          },
          openChild: Effect.fn("HostTest.raceOpenChild")(function* (parentFd, segment) {
            const opened = libc.openDirAt(parentFd, segment);
            if (!opened.ok) {
              return opened.errno === Native.ENOENT
                ? { _tag: "missing" as const }
                : { _tag: "symlink" as const };
            }
            if (segment === "a" && !swapped) {
              swapped = true;
              yield* fs.rename(`${dir}/a`, `${dir}/a-moved`);
              yield* fs.symlink(outside, `${dir}/a`);
            }
            return { _tag: "directory" as const, dir: opened.value };
          }),
          makeChildDir: (parentFd, segment, mode) => {
            const made = libc.mkdirAt(parentFd, segment, mode);
            return Effect.succeed(made.ok ? "created" : "exists");
          },
          closeDir: (fd) =>
            Effect.sync(() => {
              libc.close(fd);
            }),
        });

        const result = yield* verify(dir, "a/child", { createMissingDirs: true });
        assert.deepStrictEqual(result.created, [`${dir}/a/child`]);
        // Child was created inside the original pinned directory (`a-moved`), NEVER in `outside`!
        const escaped = yield* fs.exists(`${outside}/child`);
        const stayedInside = yield* fs.exists(`${dir}/a-moved/child`);
        assert.isFalse(escaped);
        assert.isTrue(stayedInside);
      }),
    );

    it.effect("prepares a volume directory and refuses a symlink in its place", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const host = yield* liveHost();
        const dir = yield* tempDir;
        const owner = yield* fs.stat(dir);
        const ids = {
          uid: hostUid(Option.getOrElse(owner.uid, () => 0)),
          gid: hostGid(Option.getOrElse(owner.gid, () => 0)),
        };
        yield* host.ensureVolumeDir(`${dir}/vol_1.1`, { ...ids, mode: FileMode.fromStat(0o750) });
        const made = yield* fs.stat(`${dir}/vol_1.1`);
        assert.strictEqual(made.mode & 0o777, 0o750);
        yield* host.ensureVolumeDir(`${dir}/vol_1.1`, { ...ids, mode: FileMode.fromStat(0o700) });
        const again = yield* fs.stat(`${dir}/vol_1.1`);
        assert.strictEqual(again.mode & 0o777, 0o700);

        yield* fs.symlink("/etc", `${dir}/vol_2.1`);
        const refused = yield* Effect.flip(
          host.ensureVolumeDir(`${dir}/vol_2.1`, { ...ids, mode: FileMode.fromStat(0o750) }),
        );
        assert.strictEqual(refused._tag, "SymlinkRefused");
      }),
    );

    it.effect("reads cgroup v2 files, and reports a vanished cgroup", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const host = yield* liveHost();
        const cgroup = yield* tempDir;
        yield* fs.writeFileString(`${cgroup}/cpu.stat`, CPU_STAT);
        yield* fs.writeFileString(`${cgroup}/memory.current`, "104857600\n");
        yield* fs.writeFileString(`${cgroup}/memory.max`, "536870912\n");
        yield* fs.writeFileString(`${cgroup}/memory.swap.max`, "max\n");
        yield* fs.writeFileString(`${cgroup}/memory.events`, MEMORY_EVENTS);
        yield* fs.writeFileString(`${cgroup}/pids.max`, "512\n");
        yield* fs.writeFileString(`${cgroup}/pids.current`, "17\n");

        const metrics = yield* host.readCgroupMetrics(cgroup);
        assert.strictEqual(metrics.cpu?.usageUsec, 1_200_345);
        assert.deepStrictEqual(metrics.memory, {
          current: 104_857_600,
          max: 536_870_912,
          swapMax: "max",
          events: { low: 0, high: 0, max: 12, oom: 2, oomKill: 1 },
        });
        assert.isNull(metrics.io);
        assert.deepStrictEqual(metrics.pids, { current: 17, max: 512 });

        const gone = yield* Effect.flip(host.readCgroupMetrics(`${cgroup}/gone`));
        assert.strictEqual(gone._tag, "CgroupNotFound");
      }),
    );

    it.effect("counts a write to a RAID1 array once, not once more per disk", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* tempDir;
        const cgroup = yield* tempDir;
        // As on a real node: md126 over a partition of each disk, LVM over the array, and a lone disk.
        const block = (name: string) => `${root}/sys/devices/${name}`;
        const add = Effect.fn(function* (name: string, id: string, under?: ReadonlyArray<string>) {
          yield* fs.makeDirectory(block(name), { recursive: true });
          yield* fs.writeFileString(`${block(name)}/dev`, `${id}\n`);
          yield* fs.symlink(block(name), `${root}/sys/dev/block/${id}`);
          if (under === undefined) return;
          yield* fs.makeDirectory(`${block(name)}/slaves`);
          for (const slave of under) {
            yield* fs.symlink(block(slave), `${block(name)}/slaves/${slave.replaceAll("/", "-")}`);
          }
        });
        yield* fs.makeDirectory(`${root}/sys/dev/block`, { recursive: true });
        yield* add("nvme0n1", "259:0", []);
        yield* add("nvme0n1/nvme0n1p4", "259:4");
        yield* fs.writeFileString(`${block("nvme0n1/nvme0n1p4")}/partition`, "4\n");
        yield* add("nvme1n1", "259:5", []);
        yield* add("nvme1n1/nvme1n1p4", "259:9");
        yield* fs.writeFileString(`${block("nvme1n1/nvme1n1p4")}/partition`, "4\n");
        yield* add("md126", "9:126", ["nvme0n1/nvme0n1p4", "nvme1n1/nvme1n1p4"]);
        yield* add("dm-0", "254:0", ["md126"]);
        yield* add("sda", "8:0", []);
        const host = yield* liveHost(root);
        const ioOf = Effect.fn(function* (devices: Readonly<Record<string, number>>) {
          const stat = Object.entries(devices).map(
            ([id, bytes]) =>
              `${id} rbytes=${bytes} wbytes=${bytes * 2} rios=1 wios=1 dbytes=0 dios=0`,
          );
          yield* fs.writeFileString(`${cgroup}/io.stat`, `${stat.join("\n")}\n`);
          return (yield* host.readCgroupMetrics(cgroup)).io;
        });

        const raid = { "259:5": 100, "259:0": 100, "9:126": 100 };
        const array = yield* ioOf(raid);
        assert.deepStrictEqual(array, { readBytes: 100, writeBytes: 200 });
        const lvmOnArray = yield* ioOf({ ...raid, "254:0": 100 });
        assert.deepStrictEqual(lvmOnArray, { readBytes: 100, writeBytes: 200 });
        const withLoneDisk = yield* ioOf({ ...raid, "8:0": 7 });
        assert.deepStrictEqual(withLoneDisk, { readBytes: 107, writeBytes: 214 });
        const plainDisk = yield* ioOf({ "259:0": 5 });
        assert.deepStrictEqual(plainDisk, { readBytes: 5, writeBytes: 10 });
        const unknown = yield* ioOf({ "7:99": 3 });
        assert.deepStrictEqual(unknown, { readBytes: 3, writeBytes: 6 });
      }),
    );

    it.effect(
      "takes the store lock with flock, refuses a second holder without leaking fds, and frees it on close",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const host = yield* liveHost();
          const dir = yield* tempDir;
          const lock = `${dir}/store.lock`;
          const scope = yield* Scope.make();
          yield* Scope.provide(host.acquireStoreLock(lock), scope);

          const retryScope = yield* Scope.make();
          const before = (yield* fs.readDirectory("/proc/self/fd")).length;
          for (const _ of Arr.range(1, 10)) {
            const held = yield* Scope.provide(host.acquireStoreLock(lock), retryScope).pipe(
              Effect.flip,
            );
            assert.include(held, { _tag: "LockHeld", path: lock });
          }
          const after = (yield* fs.readDirectory("/proc/self/fd")).length;
          assert.isAtMost(after, before + 1);
          yield* Scope.close(retryScope, Exit.void);

          yield* Scope.close(scope, Exit.void);
          yield* host.acquireStoreLock(lock).pipe(Effect.scoped);
        }),
    );

    it.effect("refuses quota calls where the filesystem or caller has none", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const host = yield* liveHost();
        const directory = yield* Config.String("ALLOCO_TEST_HOST_TMPDIR");
        const dir = yield* fs.makeTempDirectoryScoped({ directory, prefix: "alloco-quota-" });
        const probe = yield* host.probeNode({ volumesDir: dir, gatewayPorts: PORTS });
        // FS_IOC_FSGETXATTR reads any inode the filesystem supports it on: an untagged one is 0.
        const before = yield* Effect.exit(host.getVolumeProject(dir));
        if (Exit.isSuccess(before))
          assert.deepStrictEqual(before.value, { projectId: 0, inherit: false });
        const result = yield* Effect.exit(
          host.setVolumeQuota(dir, { projectId: 4242, bytesCap: 1024 * 1024, inodesCap: 100 }),
        );
        // Only a root caller on an ext4 `prjquota` or XFS `pquota` mount gets past this.
        if (probe.projectQuota.supported && Exit.isSuccess(result)) return;
        const refused = yield* Effect.flip(host.getVolumeQuotaUsage(dir, 4242));
        if (refused._tag === "QuotaError") {
          // A tmpfs with user quotas rejects PRJQUOTA with EINVAL.
          const TMPFS_MAGIC = 0x0102_1994;
          if (refused.errno === "EINVAL")
            assert.strictEqual(NodeFS.statfsSync(dir).type, TMPFS_MAGIC);
          else assert.include(["EPERM", "ESRCH"], refused.errno);
        } else assert.strictEqual(refused._tag, "QuotaUnavailable");
        assert.isTrue(Exit.isFailure(result));
        const stillThere = yield* fs.exists(dir);
        assert.isTrue(stillThere);
      }),
    );

    it.effect("probes the node read-only from /proc and /sys", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* tempDir;
        const volumes = yield* tempDir;
        const path = yield* Path.Path;
        const write = (file: string, content: string) =>
          Effect.andThen(
            fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }),
            fs.writeFileString(path.join(root, file), content),
          );
        yield* write("proc/sys/kernel/osrelease", "6.12.116+deb13-amd64\n");
        yield* write("sys/fs/cgroup/cgroup.controllers", "cpuset cpu memory pids\n");
        yield* write("sys/module/apparmor/parameters/enabled", "Y\n");
        yield* write("sys/kernel/security/lsm", "lockdown,capability,landlock,yama,apparmor");
        yield* write(
          "proc/self/mountinfo",
          `${mountLine(1, "/", "ext4", "rw")}\n${mountLine(2, volumes, "ext4", "rw,prjquota")}\n`,
        );
        yield* write("proc/net/tcp", TCP);
        yield* write(
          "proc/net/route",
          [
            "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT",
            "eth0\t00000000\t0100A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0",
            "eth0\t0001A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0",
            "docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0",
            "wg0\t0000000A\t00000000\t0001\t0\t0\t0\t000000FF\t0\t0\t0",
            "down0\t00002A0A\t00000000\t0000\t0\t0\t0\t0000FFFF\t0\t0\t0",
          ].join("\n"),
        );

        const host = yield* liveHost(root);
        const probe = yield* host.probeNode({ volumesDir: volumes, gatewayPorts: PORTS });
        assert.strictEqual(probe.kernelVersion, "6.12.116+deb13-amd64");
        assert.deepStrictEqual(probe.cgroup, {
          version: "2",
          cpu: true,
          memory: true,
          pids: true,
          io: false,
        });
        assert.deepStrictEqual(probe.lsm, { kind: "apparmor", detail: "AppArmor enabled" });
        assert.include(probe.projectQuota, { supported: true, fsType: "ext4" });
        assert.deepStrictEqual(probe.portsFree, { http: true, https: false });
        assert.deepStrictEqual(probe.routes, [
          { device: "eth0", destination: "0.0.0.0/0" },
          { device: "eth0", destination: "192.168.1.0/24" },
          { device: "docker0", destination: "172.17.0.0/16" },
          { device: "wg0", destination: "10.0.0.0/8" },
        ]);
        assert.isAbove(probe.storageHeadroom.totalBytes, 0);
      }),
    );

    it.effect("says no LSM is enabled without blaming an empty list it could not read", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* tempDir;
        const volumes = yield* tempDir;
        const path = yield* Path.Path;
        const write = (file: string, content: string) =>
          Effect.andThen(
            fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }),
            fs.writeFileString(path.join(root, file), content),
          );
        yield* write("proc/sys/kernel/osrelease", "6.12.116\n");
        const host = yield* liveHost(root);
        const unmounted = yield* host.probeNode({ volumesDir: volumes, gatewayPorts: PORTS });
        assert.deepStrictEqual(unmounted.lsm, {
          kind: "none",
          detail: "neither AppArmor nor SELinux is enabled",
        });
        yield* write("sys/kernel/security/lsm", "lockdown,capability,landlock,yama");
        const listed = yield* host.probeNode({ volumesDir: volumes, gatewayPorts: PORTS });
        assert.strictEqual(
          listed.lsm.detail,
          "neither AppArmor nor SELinux is enabled (active: lockdown,capability,landlock,yama)",
        );
      }),
    );

    it.effect("reads this host's own IPv4 routes", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const text = yield* fs.readFileString("/proc/net/route");
        const lines = text.trim().split("\n").length - 1;
        assert.isAtMost(Proc.ipv4Routes(text).length, lines);
        for (const route of Proc.ipv4Routes(text)) {
          assert.match(route.destination, /^\d+\.\d+\.\d+\.\d+\/\d+$/u);
        }
      }),
    );
  },
);
