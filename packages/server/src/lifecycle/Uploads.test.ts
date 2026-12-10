import * as NodeFSP from "node:fs/promises";

import { Access } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Stream from "effect/Stream";

import type { Principal } from "#access/PrincipalLoader.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { sha256Hex } from "#crypto/Crypto.ts";
import { FakeEngineControl } from "#engine/FakeEngine.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { Conflict } from "#store/Errors.ts";
import { Failpoints } from "#store/Failpoints.ts";
import * as TestStore from "#store/TestStore.ts";

import { Backups } from "./Backups.ts";
import {
  excludedBy,
  managedEula,
  MiB,
  onNode,
  ran,
  type Scene,
  server,
  statesOf,
  write,
} from "./TestBackups.ts";

const ARCHIVE = new TextEncoder().encode("an archive from another host");

const bodyOf = (bytes: Uint8Array) => Stream.make(bytes);

const uploading = (
  scene: Scene,
  input: {
    readonly bytes?: Uint8Array;
    readonly declaredBytes?: number | undefined;
    readonly body?: Stream.Stream<Uint8Array, Conflict>;
    readonly as?: Principal;
  } = {},
) =>
  Effect.flatMap(Backups, (backups) => {
    const bytes = input.bytes ?? ARCHIVE;
    return backups.upload(input.as ?? scene.admin, scene.volume.id, {
      declaredBytes: "declaredBytes" in input ? input.declaredBytes : bytes.byteLength,
      body: input.body ?? bodyOf(bytes),
    });
  });

const decodeJob = Schema.decodeUnknownEffect(
  Schema.Struct({ archive: Schema.String, source: Schema.String, sha256: Schema.String }),
);

const restoredFrom = (scene: Scene) =>
  Effect.flatMap(Ref.get(scene.script.restoreJobs), (jobs) =>
    Effect.forEach(jobs, (job) => Effect.orDie(decodeJob(job)), { concurrency: 1 }),
  );

const uploads = TestAccess.select`
  SELECT state, format, size_bytes, uploaded_by IS NOT NULL, expires_at IS NOT NULL
  FROM backup WHERE kind = 'uploaded' ORDER BY seq`;

/** The objects the node's backup store holds for the scene's volume, temp files included. */
const storedOf = (scene: Scene) =>
  Effect.promise(() =>
    NodeFSP.readdir(`${scene.backupsDir}/${scene.volume.id}`).catch(
      (): ReadonlyArray<string> => [],
    ),
  );

layer(TestStore.platform, { buildPerTest: true })("uploads", (it) => {
  it.effect("stores an upload, then restores it like a backup, after a safety backup", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const writer = yield* server(scene, "paper", "game");
        yield* managedEula(writer);
        const record = yield* uploading(scene);
        assert.deepInclude(record, {
          kind: "uploaded",
          state: "done",
          format: "tar",
          sizeBytes: ARCHIVE.byteLength,
          sha256: sha256Hex(ARCHIVE),
          includesManagedFiles: false,
        });
        const stored = yield* storedOf(scene);
        assert.deepStrictEqual(stored, [`${record.id}.upload`]);

        const backups = yield* Backups;
        const operation = yield* ran(
          backups.restore(scene.admin, record.id, { keepStopped: false }),
        );
        assert.strictEqual(operation.state, "done", operation.error ?? "");
        const checks = yield* Ref.get(scene.script.checkJobs);
        assert.lengthOf(checks, 1);
        assert.deepInclude(checks[0], { source: "upload", archive: "/in/restore.archive" });
        // The check runs as the volume's owner and sees nothing but the archive.
        const control = yield* FakeEngineControl;
        const created = yield* control.created;
        const checkers = created.filter(({ body }) => body.Cmd?.[0] === "check");
        assert.deepStrictEqual(
          checkers.map(({ body }) => ({
            user: body.User,
            mounts: body.HostConfig.Mounts.map((mount) => [mount.Target, mount.ReadOnly]),
            caps: body.HostConfig.CapAdd ?? [],
          })),
          [{ user: "1000:1000", mounts: [["/in", true]], caps: [] }],
        );
        const jobs = yield* restoredFrom(scene);
        assert.deepStrictEqual(jobs, [
          { archive: "/in/restore.archive", source: "upload", sha256: sha256Hex(ARCHIVE) },
        ]);
        // The worker leaves what alloco manages out of what it lands.
        const kept = yield* excludedBy("restore");
        assert.deepStrictEqual(kept, [["eula.txt"]]);
        const states = yield* statesOf([writer]);
        assert.deepStrictEqual(states, ["running"]);
        const now = yield* Clock.currentTimeMillis;
        const expired =
          yield* TestAccess.select`SELECT expires_at <= ${now} FROM backup WHERE id = ${record.id}`;
        assert.deepStrictEqual(expired, [[1]], "a restored upload expires");
        const history =
          yield* TestAccess.select`SELECT verb FROM history_entry WHERE verb LIKE 'volume.%'`;
        assert.deepStrictEqual(history, [["volume.import"]]);
        yield* backups.settle;
        const left = yield* uploads;
        assert.deepStrictEqual(left, []);
      }),
    ),
  );

  it.effect("refuses an archive larger than the volume, early or as it arrives", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const declared = yield* Effect.flip(
          uploading(scene, { declaredBytes: 80 * MiB, body: Stream.die("never read") }),
        );
        assert.strictEqual(declared._tag, "UploadTooLarge");
        // A body longer than it said is cut where it says.
        const lied = yield* Effect.flip(uploading(scene, { declaredBytes: 4 }));
        assert.strictEqual(lied._tag, "UploadTooLarge");
        const short = yield* Effect.flip(uploading(scene, { declaredBytes: 64 }));
        assert.deepInclude(short, { _tag: "Conflict", code: "upload_rejected" });
        const unsized = yield* Effect.flip(uploading(scene, { declaredBytes: undefined }));
        assert.deepInclude(unsized, { _tag: "Invalid", code: "length_required" });
        const rows = yield* uploads;
        assert.deepStrictEqual(rows, []);
        const stored = yield* storedOf(scene);
        assert.deepStrictEqual(stored, []);
      }),
    ),
  );

  it.effect("takes one upload per volume at a time, and keeps nothing of a broken one", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const slow = yield* uploading(scene, {
          body: Stream.concat(Stream.fromEffectDrain(Deferred.await(gate)), bodyOf(ARCHIVE)),
        }).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        const arriving = yield* uploads;
        assert.deepStrictEqual(arriving, [["running", null, ARCHIVE.byteLength, 1, 1]]);
        const second = yield* Effect.flip(uploading(scene));
        assert.deepInclude(second, { _tag: "Conflict", code: "upload_in_progress" });
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(slow);

        const broken = yield* uploading(scene, {
          body: Stream.fail(Conflict.make({ code: "upload_rejected", detail: "cut" })),
        }).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(broken));
        const rows = yield* uploads;
        assert.deepStrictEqual(rows, [["done", "tar", ARCHIVE.byteLength, 1, 1]]);
        const stored = yield* storedOf(scene);
        assert.lengthOf(stored, 1);
      }),
    ),
  );

  it.effect("keeps nothing of an upload whose sender hangs up before it is whole", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const sending = yield* uploading(scene, {
          declaredBytes: ARCHIVE.byteLength * 2,
          body: Stream.concat(bodyOf(ARCHIVE), Stream.never),
        }).pipe(Effect.forkChild);
        yield* uploads.pipe(
          Effect.tap(() => Effect.yieldNow),
          Effect.repeat({ until: (rows) => rows.length > 0, times: 200 }),
        );
        yield* Fiber.interrupt(sending);
        const rows = yield* uploads;
        assert.deepStrictEqual(rows, []);
        const stored = yield* storedOf(scene);
        assert.deepStrictEqual(stored, []);
      }),
    ),
  );

  it.effect("keeps a whole archive even when its sender hangs up as it is recorded", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const commits = yield* CommitCoordinator;
        const held = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        const hold = commits
          .commit(
            Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(gate)).pipe(
              Effect.as({ result: undefined }),
            ),
          )
          .pipe(Effect.orDie, Effect.forkChild);
        // The last of the body takes the commit lock, so the sender waits on it to record.
        const holding = yield* Deferred.make<Fiber.Fiber<void>>();
        const sending = yield* uploading(scene, {
          body: Stream.concat(
            bodyOf(ARCHIVE),
            Stream.fromEffectDrain(
              Effect.andThen(
                Effect.flatMap(hold, (fiber) => Deferred.succeed(holding, fiber)),
                Deferred.await(held),
              ),
            ),
          ),
        }).pipe(Effect.forkChild);
        // Whole: stored under its own name, no longer a temporary file.
        yield* storedOf(scene).pipe(
          Effect.tap(() => Effect.yieldNow),
          Effect.repeat({
            until: (names) => names.some((name) => name.endsWith(".upload")),
            times: 200,
          }),
        );
        const hangingUp = yield* Effect.forkChild(Fiber.interrupt(sending));
        yield* Effect.yieldNow;
        yield* Deferred.succeed(gate, undefined);
        const holder = yield* Deferred.await(holding);
        yield* Fiber.join(holder);
        yield* Fiber.join(hangingUp);
        const rows = yield* uploads;
        assert.deepStrictEqual(rows, [["done", "tar", ARCHIVE.byteLength, 1, 1]]);
      }),
    ),
  );

  it.effect("frees the volume when an upload is cancelled as its arrival is recorded", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const failpoints = yield* Failpoints;
        const held = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        const sending = yield* uploading(scene, { body: Stream.never }).pipe(Effect.forkChild);
        // The arrival commits, then holds before its sender hears so.
        yield* failpoints.holdOn(
          "afterCommit",
          sending.id,
          Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(gate)),
        );
        yield* Deferred.await(held);
        const arriving = yield* uploads;
        assert.deepStrictEqual(arriving, [["running", null, ARCHIVE.byteLength, 1, 1]]);
        const cancelling = yield* Effect.forkChild(Fiber.interrupt(sending));
        yield* Effect.yieldNow;
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(cancelling);
        const rows = yield* uploads;
        assert.deepStrictEqual(rows, []);
        const next = yield* uploading(scene);
        assert.strictEqual(next.state, "done");
      }),
    ),
  );

  it.effect("records which actor sent an upload, telling a person's tokens apart", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const agent = yield* TestAccess.agent(scene.admin, [
          { scope: Access.orgScope(scene.org), roleId: Access.OWNER_ROLE_ID },
        ]);
        const sent = yield* uploading(scene, { as: agent });
        const senders =
          yield* TestAccess.select`SELECT uploaded_by FROM backup WHERE id = ${sent.id}`;
        assert.deepStrictEqual(senders, [[`token:${agent.id}`]]);
      }),
    ),
  );

  it.effect("keeps a volume's latest upload, and drops one a crash left arriving", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const backups = yield* Backups;
        const first = yield* uploading(scene);
        const second = yield* uploading(scene);
        yield* backups.settle;
        const kept = yield* TestAccess.select`SELECT id FROM backup WHERE kind = 'uploaded'`;
        assert.deepStrictEqual(kept, [[second.id]], `${first.id} is replaced`);

        const now = yield* Clock.currentTimeMillis;
        yield* write(
          SqlClient.SqlClient.use(
            (sql) => sql`
              UPDATE backup SET state = 'running', sha256 = NULL, format = NULL,
                finished_at = NULL, expires_at = ${now + 1}
              WHERE id = ${second.id}
            `,
          ),
        );
        const dropped = yield* backups.dropUnfinishedUploads;
        assert.strictEqual(dropped, 1);
        const rows = yield* uploads;
        assert.deepStrictEqual(rows, []);
        const stored = yield* storedOf(scene);
        assert.deepStrictEqual(stored, []);
      }),
    ),
  );
});
