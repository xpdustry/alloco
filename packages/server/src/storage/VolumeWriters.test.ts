/**
 * Every writer alloco has into a shared volume leaves its files to the share group, with group
 * write, so another server of the group can rewrite them under its own user.
 */
import { FileMode } from "@alloco/contract";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { hostGid, hostUid } from "@alloco/runtime/host/Ownership.ts";
import { assert, layer } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import * as TestStore from "#store/TestStore.ts";

import { KeyPatches } from "./KeyPatches.ts";
import { ManagedFiles } from "./ManagedFiles.ts";
import * as TestFiles from "./TestFiles.ts";
import { VolumeWrites } from "./VolumeWrites.ts";

const { entryAt, gives, INPUTS, setUsage, textAt } = TestFiles;
const SHARE = 2000;
const OTHER = 2001;
const encoder = new TextEncoder();

const onShared = <A, E, R>(test: (scene: TestFiles.Scene) => Effect.Effect<A, E, R>) =>
  TestFiles.onNode(test, { shareGroupGid: SHARE });

/** A path of the volume, written by each of alloco's writers to it. */
const writers = Effect.fn("writers")(function* ({ admin, unit }: TestFiles.Scene) {
  const files = yield* TestFiles.settling;
  const managed = yield* ManagedFiles;
  const patches = yield* KeyPatches;
  return {
    save: (path: string) => files.writeFile(admin, unit, `/data/${path}`, encoder.encode("abcd")),
    folder: (path: string) => files.mkdir(admin, unit, `/data/${path}`),
    upload: Effect.fn("upload")(function* (path: string) {
      const upload = yield* files.createUpload(admin, unit, `/data/${path}`, 4);
      yield* files.appendChunk(admin, upload.id, 0, encoder.encode("abcd"));
      yield* files.completeUpload(admin, upload.id);
    }),
    managed: Effect.fn("managed")(function* (path: string) {
      yield* managed.create(admin, unit, { target: `/data/${path}`, content: "abcd" });
      yield* managed.writeIntoVolumes(unit, INPUTS);
    }),
    patch: Effect.fn("patch")(function* (path: string) {
      const entries = [{ key: "motd", value: "hi" }];
      yield* patches.set(admin, unit, { target: `/data/${path}`, format: "properties", entries });
      return yield* patches.apply(unit, INPUTS);
    }),
  };
});

layer(TestStore.platform, { buildPerTest: true })("Writers of a shared volume", (it) => {
  it.effect("leave what they create to its share group", () =>
    onShared((scene) =>
      Effect.gen(function* () {
        const write = yield* writers(scene);
        yield* write.save("saved");
        yield* write.folder("folder");
        yield* write.upload("uploaded");
        yield* write.managed("made/managed");
        yield* write.patch("patched");
        yield* TestFiles.setSecret(scene.admin, scene.unit, "PASS", "hunter2");
        const managed = yield* ManagedFiles;
        yield* managed.create(scene.admin, scene.unit, {
          target: "/data/secret",
          content: "{{PASS}}",
        });
        yield* managed.writeIntoVolumes(scene.unit, INPUTS);
        for (const [path, mode] of [
          ["saved", 0o664],
          ["folder", 0o2775],
          ["uploaded", 0o664],
          ["made", 0o2775],
          ["made/managed", 0o664],
          ["patched", 0o664],
          ["secret", 0o440],
        ] as const) {
          const entry = yield* entryAt(`${scene.directory}/${path}`);
          assert.deepInclude<object | undefined>(entry, { gid: hostGid(SHARE), mode }, path);
        }
      }),
    ),
  );

  it.effect("keep the owner and mode of a file they write over, and add the group's write", () =>
    onShared((scene) =>
      Effect.gen(function* () {
        const write = yield* writers(scene);
        const host = yield* FakeHostControl;
        const theirs = { uid: hostUid(OTHER), gid: hostGid(OTHER) };
        for (const [writer, before, after] of [
          ["save", 0o755, 0o775],
          ["upload", 0o700, 0o720],
          ["patch", 0o640, 0o660],
        ] as const) {
          const path = `${scene.directory}/${writer}`;
          const mode = FileMode.fromStat(before);
          yield* host.addFile(path, encoder.encode("motd=a\n"), { ...theirs, mode });
          yield* write[writer](writer);
          const entry = yield* entryAt(path);
          assert.deepInclude<object | undefined>(
            entry,
            { uid: theirs.uid, gid: hostGid(SHARE), mode: after },
            writer,
          );
        }
      }),
    ),
  );

  it.effect("extract an archive as the share group", () =>
    onShared((scene) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const write = yield* writers(scene);
        yield* write.save("world.zip");
        yield* files.extractArchive(scene.admin, scene.unit, "/data/world.zip", "/data", true);
        const created = yield* (yield* FakeEngineControl).created;
        const extract = created.at(-1);
        assert.include(extract?.resolved.groups ?? [], SHARE);
        assert.include(extract?.resolved.process.cmd?.[1] ?? "", '"shared":true');
      }),
    ),
  );

  it.effect("take turns, a key patch after a save, and each within the volume's room", () =>
    onShared((scene) =>
      Effect.gen(function* () {
        const { directory, volume } = scene;
        const write = yield* writers(scene);
        const writes = yield* VolumeWrites;
        const saved = yield* Deferred.make<void>();
        const save = yield* Effect.forkChild(writes.serialize(volume.id, Deferred.await(saved)));
        yield* Effect.yieldNow;
        const patching = yield* Effect.forkChild(write.patch("a"));
        yield* Effect.repeat(Effect.yieldNow, { times: 50 });
        yield* gives(textAt(`${directory}/a`), undefined);
        yield* Deferred.succeed(saved, undefined);
        yield* Fiber.join(save);
        yield* Fiber.join(patching);
        yield* gives(textAt(`${directory}/a`), "motd=hi\n");
        yield* setUsage(directory, { bytesUsed: volume.capBytes, inodesUsed: 5 });
        const { warnings } = yield* write.patch("b");
        assert.lengthOf(warnings, 1);
        yield* gives(textAt(`${directory}/b`), undefined);
      }),
    ),
  );
});
