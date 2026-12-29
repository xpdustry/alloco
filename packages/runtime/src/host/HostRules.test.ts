import * as NodeFS from "node:fs";

import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Random from "effect/Random";
import * as Stream from "effect/Stream";

import { hostGid } from "./Ownership.ts";
import { ME, mode, modeOf, scene, write } from "./TestHost.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const FILE = { mode: mode(0o644) };

describe("writing below a directory a server can change", () => {
  it.effect("lands content, mode and owner whole, and leaves no temporary file", () =>
    Effect.gen(function* () {
      const { host, dir } = yield* scene();
      write(`${dir}/config/server.properties`, "old\n");
      yield* host.writeFileAt(dir, "config/server.properties", bytes("motd=hello\n"), {
        mode: mode(0o640),
        ...ME,
      });
      assert.strictEqual(
        NodeFS.readFileSync(`${dir}/config/server.properties`, "utf8"),
        "motd=hello\n",
      );
      assert.strictEqual(modeOf(`${dir}/config/server.properties`), 0o640);
      const longest = `${"é".repeat(127)}x`;
      yield* host.writeFileAt(dir, `config/${longest}`, bytes("long"), FILE);
      assert.deepStrictEqual(NodeFS.readdirSync(`${dir}/config`).toSorted(), [
        "server.properties",
        longest,
      ]);
      assert.deepStrictEqual(NodeFS.readdirSync(dir), ["config"]);
      const orphan = yield* Effect.flip(host.writeFileAt(dir, "nope/file", bytes("x"), FILE));
      assert.include(orphan, { _tag: "HostFsError", detail: "no parent directory" });
    }),
  );

  it.effect("syncs the file and both folders whose names change, before it says so", () =>
    Effect.gen(function* () {
      let syncs = 0;
      const { host, dir } = yield* scene({ beforeSync: () => void (syncs += 1) });
      NodeFS.mkdirSync(`${dir}/world`);
      yield* host.writeFileAt(dir, "world/level.dat", bytes("x"), FILE);
      assert.strictEqual(syncs, 3);
      yield* host.writeFileAt(dir, "at-the-root", bytes("x"), FILE);
      assert.strictEqual(syncs, 5);
    }),
  );

  it.effect("never writes through a symlink", () =>
    Effect.gen(function* () {
      const { host, dir, outside } = yield* scene();
      write(`${outside}/secret`, "untouched");
      NodeFS.symlinkSync(outside, `${dir}/link`);
      NodeFS.symlinkSync(`${outside}/secret`, `${dir}/leaf`);
      const parent = yield* Effect.flip(host.writeFileAt(dir, "link/secret", bytes("x"), FILE));
      assert.strictEqual(parent._tag, "SymlinkRefused");
      yield* host.writeFileAt(dir, "leaf", bytes("mine"), FILE);
      assert.isTrue(NodeFS.lstatSync(`${dir}/leaf`).isFile(), "the symlink itself is replaced");
      assert.strictEqual(NodeFS.readFileSync(`${outside}/secret`, "utf8"), "untouched");
    }),
  );

  it.effect("creates a file only where nothing is, not even a dangling symlink", () =>
    Effect.gen(function* () {
      const { host, dir, outside } = yield* scene();
      write(`${dir}/taken`, "kept");
      NodeFS.symlinkSync(`${outside}/elsewhere`, `${dir}/dangling`);
      yield* host.createFileAt(dir, "fresh", bytes("new"), FILE);
      for (const name of ["taken", "dangling"]) {
        const refused = yield* Effect.flip(host.createFileAt(dir, name, bytes("x"), FILE));
        assert.strictEqual(refused._tag, "FileExists");
      }
      assert.deepStrictEqual(NodeFS.readdirSync(dir).toSorted(), ["dangling", "fresh", "taken"]);
      assert.strictEqual(NodeFS.readFileSync(`${dir}/taken`, "utf8"), "kept");
      assert.deepStrictEqual(NodeFS.readdirSync(outside), []);
    }),
  );

  it.effect("never writes through an entry already at its temporary's name", () =>
    Effect.gen(function* () {
      const { host, dir } = yield* scene();
      const suffix = yield* Random.nextIntBetween(0, 2 ** 31).pipe(Random.withSeed("seed"));
      write(`${dir}/sentinel`, "sentinel");
      NodeFS.linkSync(
        `${dir}/sentinel`,
        `${dir}/.alloco-${suffix.toString(36).padStart(6, "0")}.tmp`,
      );
      const written = host.writeFileAt(dir, "target", bytes("written"), FILE);
      yield* Effect.flip(Random.withSeed(written, "seed"));
      assert.strictEqual(NodeFS.readFileSync(`${dir}/sentinel`, "utf8"), "sentinel");
      assert.isFalse(NodeFS.existsSync(`${dir}/target`));
    }),
  );

  it.effect("fills its temporary at the root, where the sweep after a crash looks", () =>
    Effect.gen(function* () {
      const { host, dir } = yield* scene();
      NodeFS.mkdirSync(`${dir}/world/region`, { recursive: true });
      const half = yield* Deferred.make<void>();
      const rest = yield* Deferred.make<void>();
      const pause = Effect.andThen(Deferred.succeed(half, undefined), Deferred.await(rest));
      const body = Stream.succeed(new Uint8Array(1024)).pipe(
        Stream.concat(Stream.fromEffectDrain(pause)),
      );
      const writing = yield* Effect.forkChild(
        host.writeStreamToFile(dir, "world/region/r.0.0.mca", body, { ...FILE, maxBytes: 4096 }),
      );
      yield* Deferred.await(half);
      const temporary = NodeFS.readdirSync(dir).filter((name) => /^\.alloco-.+\.tmp$/u.test(name));
      assert.lengthOf(temporary, 1);
      assert.deepStrictEqual(NodeFS.readdirSync(`${dir}/world/region`), []);
      yield* Deferred.succeed(rest, undefined);
      yield* Fiber.join(writing);
      assert.deepStrictEqual(NodeFS.readdirSync(`${dir}/world/region`), ["r.0.0.mca"]);
      assert.deepStrictEqual(NodeFS.readdirSync(dir), ["world"]);
    }),
  );

  it.effect("stops reading a stream at the byte cap, and keeps nothing of it", () =>
    Effect.gen(function* () {
      const { host, dir } = yield* scene();
      let pulled = 0;
      const endless = Stream.fromEffectRepeat(
        Effect.sync(() => {
          pulled += 1;
          return new Uint8Array(1024);
        }),
      );
      const options = { ...FILE, maxBytes: 4096 };
      const capped = yield* Effect.flip(host.writeStreamToFile(dir, "big", endless, options));
      assert.include(capped, { _tag: "HostFsError", detail: "larger than 4096 bytes" });
      assert.strictEqual(pulled, 5);
      assert.deepStrictEqual(NodeFS.readdirSync(dir), []);
      const exact = endless.pipe(Stream.take(4));
      const written = yield* host.writeStreamToFile(dir, "exact", exact, options);
      assert.strictEqual(written, 4096);
    }),
  );

  it.effect(
    "gives a written file the group it was asked for, with no uid given",
    () =>
      Effect.gen(function* () {
        const { host, dir } = yield* scene();
        yield* host.writeFileAt(dir, "f", bytes("f"), { ...FILE, gid: hostGid(4242) });
        assert.strictEqual(NodeFS.statSync(`${dir}/f`).gid, 4242);
      }),
    { tags: ["root"] },
  );
});

describe("making directories", () => {
  it.effect("owns only what it made, and refuses symlinks and files on the way", () =>
    Effect.gen(function* () {
      const { host, dir, outside } = yield* scene();
      NodeFS.mkdirSync(`${dir}/world`);
      NodeFS.chmodSync(`${dir}/world`, 0o750);
      const owner = { ...ME, mode: mode(0o705) };
      const created = yield* host.ensureNestedDir(dir, "world/region/r0", owner);
      assert.deepStrictEqual(created, [`${dir}/world/region`, `${dir}/world/region/r0`]);
      assert.strictEqual(modeOf(`${dir}/world/region/r0`), 0o705);
      assert.strictEqual(modeOf(`${dir}/world`), 0o750);
      const again = yield* host.ensureNestedDir(dir, "world/region/r0", owner);
      assert.deepStrictEqual(again, []);

      NodeFS.symlinkSync(outside, `${dir}/plugins`);
      write(`${dir}/server.jar`);
      const symlink = yield* Effect.flip(host.ensureNestedDir(dir, "plugins/x", owner));
      assert.strictEqual(symlink._tag, "SymlinkRefused");
      const file = yield* Effect.flip(host.ensureNestedDir(dir, "server.jar", owner));
      assert.include(file, { _tag: "HostFsError", detail: "not a directory" });
      assert.deepStrictEqual(NodeFS.readdirSync(outside), []);
    }),
  );

  it.effect("prepares a volume directory, and refuses a symlink in its place", () =>
    Effect.gen(function* () {
      const { host, dir, outside } = yield* scene();
      const before = modeOf(outside);
      for (const bits of [0o750, 0o700]) {
        yield* host.ensureVolumeDir(`${dir}/vol_1.1`, { ...ME, mode: mode(bits) });
        assert.strictEqual(modeOf(`${dir}/vol_1.1`), bits);
      }
      NodeFS.symlinkSync(outside, `${dir}/vol_2.1`);
      const swapped = host.ensureVolumeDir(`${dir}/vol_2.1`, { ...ME, mode: mode(0o555) });
      const refused = yield* Effect.flip(swapped);
      assert.strictEqual(refused._tag, "SymlinkRefused");
      assert.strictEqual(modeOf(outside), before);
    }),
  );
});
