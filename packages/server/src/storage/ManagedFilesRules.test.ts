/**
 * Managed files at the edges of where they land: a read-only mount they never touch, the inode a
 * new one takes in a volume, and a bound source that is no longer a file.
 */
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { containerGid, containerUid } from "@alloco/runtime/host/Ownership.ts";
import * as ProjectQuota from "@alloco/runtime/host/ProjectQuota.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as TestAccess from "#access/TestAccess.ts";
import { Variables } from "#catalog/VariableService.ts";
import * as TestStore from "#store/TestStore.ts";

import { ManagedFiles } from "./ManagedFiles.ts";
import { mountReadOnly, onNode } from "./TestFiles.ts";

const MANAGED = "/run/alloco-managed";
const INPUTS = {
  builtins: { organisation: "acme", project: "games", server: "paper", domain: null, ports: [] },
};

layer(TestStore.platform, { buildPerTest: true })("Managed files rules", (it) => {
  it.effect("leaves a file on a mount that turned read-only when it leaves configuration", () =>
    onNode(({ admin, unit, directory }) =>
      Effect.gen(function* () {
        const files = yield* ManagedFiles;
        const made = yield* files.create(admin, unit, { target: "/data/ops.json", content: "[]" });
        yield* files.writeIntoVolumes(unit, INPUTS);
        yield* mountReadOnly(unit);
        yield* files.delete(admin, unit, made.id);
        const host = yield* FakeHostControl;
        const kept = yield* host.entry(`${directory}/ops.json`);
        assert.deepInclude(kept, { type: "file" });
      }),
    ),
  );

  it.effect("leaves a file it never wrote alone when a refused secret render is dropped", () =>
    onNode(
      ({ admin, unit, volume, directory }) =>
        Effect.gen(function* () {
          const files = yield* ManagedFiles;
          const host = yield* FakeHostControl;
          const usage = (bytesUsed: number) =>
            Effect.andThen(
              host.setUsage(directory, { bytesUsed, inodesUsed: 1 }),
              Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory)),
            );
          yield* (yield* Variables).edit(admin, { kind: "unit", id: unit }, [
            { op: "set", key: "PASS", kind: "secret", value: "s3" },
          ]);
          yield* host.addFile(`${directory}/mine.conf`, new TextEncoder().encode("mine"));
          const made = yield* files.create(admin, unit, {
            target: "/data/mine.conf",
            content: "pass={{PASS}}\n",
          });
          // The volume is full: the first render is refused before it touches the file.
          yield* usage(volume.capBytes);
          const refused = yield* TestAccess.refusal(files.writeIntoVolumes(unit, INPUTS));
          assert.strictEqual(refused, "FilesOverDiskLimit");
          yield* usage(0);
          yield* files.delete(admin, unit, made.id);
          const kept = yield* host.entry(`${directory}/mine.conf`);
          assert.strictEqual(
            kept?.type === "file" ? new TextDecoder().decode(kept.content) : kept?.type,
            "mine",
          );
        }),
      { softQuota: true },
    ),
  );

  it.effect("charges a new file in a volume its inode, an existing one none", () =>
    onNode(
      ({ admin, unit, volume, directory }) =>
        Effect.gen(function* () {
          const files = yield* ManagedFiles;
          const host = yield* FakeHostControl;
          yield* host.addFile(`${directory}/kept.json`);
          yield* files.create(admin, unit, { target: "/data/kept.json", content: "[]" });
          const full = ProjectQuota.inodeCapOf(volume.capBytes);
          yield* host.setUsage(directory, { bytesUsed: 0, inodesUsed: full });
          yield* Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory));
          yield* files.writeIntoVolumes(unit, INPUTS);
          yield* files.create(admin, unit, { target: "/data/new.json", content: "[]" });
          const refused = yield* TestAccess.refusal(files.writeIntoVolumes(unit, INPUTS));
          assert.strictEqual(refused, "FilesOverDiskLimit");
          const refusedFile = yield* host.entry(`${directory}/new.json`);
          assert.isUndefined(refusedFile);
        }),
      { softQuota: true },
    ),
  );

  it.effect("refuses a start over a bound source that is no longer a file", () =>
    onNode(({ admin, unit }) =>
      Effect.gen(function* () {
        const files = yield* ManagedFiles;
        const made = yield* files.create(admin, unit, { target: "/etc/motd", content: "hi" });
        yield* files.materialize(unit, INPUTS, {
          uid: containerUid(1000),
          gid: containerGid(1000),
        });
        yield* files.verifySources(unit);
        const old = `/srv/alloco/managed/${unit}/${made.id}`;
        assert.isFalse(files.ownsSource(unit, old));
        const stale = yield* TestAccess.refusal(files.verifySources(unit, [old]));
        assert.strictEqual(stale, "NotFound");
        const host = yield* FakeHostControl;
        const source = `${MANAGED}/${unit}/${made.id}`;
        yield* host.removeEntry(source);
        yield* host.addDirectory(source);
        const refused = yield* TestAccess.refusal(files.verifySources(unit));
        assert.strictEqual(refused, "NotFound");
      }),
    ),
  );
});
