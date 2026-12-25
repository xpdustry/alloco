/**
 * What boot and recovery ask of a data directory, at edges a mutation run found untested: a file
 * too short for SQLite's header, a page count SQLite itself would not trust, a database another
 * user owns, an emptied database where backups say a node ran, and a backup with no manifest.
 */
import * as NodeFS from "node:fs";

import * as HostLayer from "@alloco/runtime/host/Host.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as Preflight from "#store/Preflight.ts";
import * as TestStore from "#store/TestStore.ts";

import * as BootGuard from "./BootGuard.ts";
import * as Recovery from "./Recovery.ts";
import { seeded } from "./TestRecovery.ts";
import { sha256Of } from "./UpdateParts.ts";

const platform = Layer.mergeAll(HostLayer.layer(), TestStore.platform);
const ROOT = { tags: ["root"] };

/** Writes `bytes` over `file` at `offset`, the rest kept. */
const overwrite = (file: string, offset: number, bytes: Buffer) => {
  const fd = NodeFS.openSync(file, "r+");
  try {
    NodeFS.writeSync(fd, bytes, 0, bytes.length, offset);
  } finally {
    NodeFS.closeSync(fd);
  }
};

const uint32 = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
};

const codesOf = Effect.fn("codesOf")(function* (dataDir: string) {
  const report = yield* Preflight.check({ dataDir, depth: "quick" });
  return report.problems.map((problem) => problem.code);
});

describe("data directory rules", () => {
  it.effect.each([
    {
      name: "a file holding SQLite's magic and nothing after",
      damage: (file: string) => NodeFS.truncateSync(file, 50),
      codes: ["database-not-sqlite"],
    },
    {
      // Counters that disagree mark the page count stale: SQLite sizes the file by its length.
      name: "a stale page count far past the file's end",
      damage: (file: string) => {
        overwrite(file, 28, uint32(0x7fff_ffff));
        overwrite(file, 92, uint32(NodeFS.readFileSync(file).readUInt32BE(24) + 1));
      },
      codes: [],
    },
  ])("judges $name as SQLite would", (row) =>
    Effect.gen(function* () {
      const { dataDir } = yield* seeded;
      row.damage(TestStore.databaseFile(dataDir));
      const codes = yield* codesOf(dataDir);
      assert.deepStrictEqual(codes, row.codes);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect(
    "names a database another user owns",
    () =>
      Effect.gen(function* () {
        const { dataDir } = yield* seeded;
        NodeFS.chownSync(TestStore.databaseFile(dataDir), 1003, 1003);
        const codes = yield* codesOf(dataDir);
        assert.deepStrictEqual(codes, ["database-owner"]);
      }).pipe(Effect.scoped, Effect.provide(platform)),
    ROOT,
  );

  it.effect("refuses a new installation over an emptied database an old node backed up", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { backupsDir } = yield* seeded;
      const dataDir = `${yield* TestStore.dataDir}/emptied`;
      yield* fs.makeDirectory(dataDir, { mode: 0o700 });
      yield* fs.writeFile(TestStore.databaseFile(dataDir), new Uint8Array(), { mode: 0o600 });
      const guard = BootGuard.layer({ dataDir, updateId: undefined, systemBackupsDir: backupsDir });
      const refused = yield* guard.pipe(Layer.build, Effect.scoped, Effect.flip);
      assert.strictEqual(refused._tag, "BootRefused");
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("restores no backup named by id that lost its manifest", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, backupsDir, backupId } = yield* seeded;
      yield* fs.remove(`${backupsDir}/${backupId}.json`);
      const before = yield* sha256Of(TestStore.databaseFile(dataDir));
      const refused = yield* Effect.flip(
        Recovery.restoreDatabase({ dataDir, backupsDir, volumesDir: dataDir, backup: backupId }),
      );
      const after = yield* sha256Of(TestStore.databaseFile(dataDir));
      assert.strictEqual(refused._tag, "RecoveryRefused");
      assert.strictEqual(after, before);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );
});
