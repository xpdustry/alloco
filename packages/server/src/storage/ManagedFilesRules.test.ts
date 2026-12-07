/**
 * Managed files at the edges of where they land: a read-only mount they never touch, the inode a
 * new one takes in a volume, and a bound source that is no longer a file.
 */
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as TestAccess from "#access/TestAccess.ts";
import { FakeHostControl } from "#host/FakeHost.ts";
import { Host } from "#host/Host.ts";
import { containerGid, containerUid } from "#host/Ownership.ts";
import * as ProjectQuota from "#host/ProjectQuota.ts";
import * as TestStore from "#store/TestStore.ts";

import { ManagedFiles } from "./ManagedFiles.ts";
import { mountReadOnly, onNode } from "./TestFiles.ts";

const MANAGED = "/srv/alloco/managed";
const INPUTS = {
  builtins: { server: "paper", project: "games", domain: null, url: null, ports: {} },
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
