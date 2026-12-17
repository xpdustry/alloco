/**
 * Backups against a real S3-compatible server: Garage in a container on the engine's bridge
 * network, its own CLI for keys and grants, and the AWS CLI beside it to look into the bucket with
 * a key alloco never holds. A reviewed policy backs a running game's volume up to the bucket,
 * prunes it, restores from it (the game attached and answering, no secret in a checkpoint),
 * downloads from it, and notices an archive deleted behind its back. Its archives hold noise zstd
 * cannot shrink below one part, so each goes up multipart and is checked against the ETag Garage
 * completed it with. A multipart upload whose
 * grant is revoked halfway leaves its parts behind, and the staging sweep clears them once the
 * grant is back.
 *
 * - `ALLOCO_LAB_S3_IMAGE` (`dxflrs/garage:v2.1.0`) and `ALLOCO_LAB_AWS_IMAGE` (`amazon/aws-cli`).
 */
import { Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import { SqlClient } from "effect/sql";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import { BackupStore } from "#backup-store/BackupStore.ts";
import type { Destination } from "#backup-store/Destination.ts";
import { Integrations } from "#catalog/Integrations.ts";
import { ConsoleBroker } from "#console/ConsoleBroker.ts";
import { BackupPolicies } from "#lifecycle/BackupPolicies.ts";
import { Backups } from "#lifecycle/Backups.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import { Files } from "#storage/Files.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";

import * as Lab from "./Lab.ts";

const images = Config.all({
  s3: Config.String("ALLOCO_LAB_S3_IMAGE").pipe(Config.withDefault("dxflrs/garage:v2.1.0")),
  aws: Config.String("ALLOCO_LAB_AWS_IMAGE").pipe(Config.withDefault("amazon/aws-cli:latest")),
});

// Garage's formats: a key id is `GK` and 24 hex digits, its secret 64.
const USER = "GK0a110c0000000000000000a1";
const SECRET = "a110c0".padEnd(64, "0");
const ROOT_USER = "GK0a110c00000000000000beef";
const ROOT_SECRET = "beef".padEnd(64, "0");
const BUCKET = "alloco";
const PREFIX = "node-lab";
const MiB = 1024 * 1024;

const CONFIG = `metadata_dir = "/var/lib/garage/meta"
data_dir = "/var/lib/garage/data"
db_engine = "sqlite"
replication_factor = 1
rpc_bind_addr = "[::]:3901"
rpc_public_addr = "127.0.0.1:3901"
rpc_secret = "${"1".padStart(64, "0")}"

[s3_api]
s3_region = "us-east-1"
api_bind_addr = "[::]:3900"
`;

const encode = (text: string) => new TextEncoder().encode(text);

/** `bytes` of xorshift32 noise: nothing zstd can shrink. */
const noise = (bytes: number) => {
  const words = new Uint32Array(Math.ceil(bytes / 4));
  let state = 0x2545_f491;
  for (let index = 0; index < words.length; index += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    words[index] = state >>> 0;
  }
  return new Uint8Array(words.buffer, 0, bytes);
};
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** The keys the AWS CLI printed as text, `None` when there were none. */
const keysOf = (printed: string) =>
  Arr.filter(Str.split(printed, /\s+/u), (key) => Str.isNonEmpty(key) && key !== "None");

/**
 * A one-node Garage for the length of the scope, its bucket granted to alloco's key and to a root
 * key the lab reads with; `garage` runs its CLI, `aws` the AWS CLI as root.
 */
const garage = Effect.gen(function* () {
  const given = yield* images;
  const server = yield* Lab.imageId(given.s3);
  const client = yield* Lab.imageId(given.aws);
  const name = `alloco-lab-s3-${(yield* Ids.make("op")).slice(-8)}`;
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-lab-garage-" });
  yield* fs.writeFileString(`${dir}/garage.toml`, CONFIG);
  yield* Effect.acquireRelease(Lab.docker(["create", "--name", name, server]), () =>
    Effect.ignore(Lab.docker(["rm", "--force", "--volumes", name])),
  );
  yield* Lab.docker(["cp", `${dir}/garage.toml`, `${name}:/etc/garage.toml`]);
  yield* Lab.docker(["start", name]);
  const cli = (args: ReadonlyArray<string>) => Lab.docker(["exec", name, "/garage", ...args]);
  const node = yield* Lab.eventually(cli(["node", "id", "-q"]), {
    within: "60 seconds",
    every: "1 second",
  });
  yield* cli(["layout", "assign", "-z", "lab", "-c", "1G", node.split("@")[0] ?? node]);
  yield* cli(["layout", "apply", "--version", "1"]);
  yield* cli(["bucket", "create", BUCKET]);
  for (const [alias, id, secret] of [
    ["alloco", USER, SECRET],
    ["root", ROOT_USER, ROOT_SECRET],
  ] as const) {
    yield* cli(["key", "import", "--yes", "-n", alias, id, secret]);
    yield* cli(["bucket", "allow", "--read", "--write", "--owner", BUCKET, "--key", alias]);
  }
  const address = yield* Lab.docker([
    "inspect",
    "--format",
    "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
    name,
  ]);
  const aws = (args: ReadonlyArray<string>) =>
    Lab.docker([
      "run",
      "--rm",
      "--network",
      `container:${name}`,
      "--env",
      `AWS_ACCESS_KEY_ID=${ROOT_USER}`,
      "--env",
      `AWS_SECRET_ACCESS_KEY=${ROOT_SECRET}`,
      "--env",
      "AWS_DEFAULT_REGION=us-east-1",
      client,
      "--endpoint-url",
      "http://127.0.0.1:3900",
      "--output",
      "text",
      ...args,
    ]);
  const listed = (operation: string, query: string) =>
    Effect.map(
      aws(["s3api", operation, "--bucket", BUCKET, "--prefix", `${PREFIX}/`, "--query", query]),
      keysOf,
    );
  return {
    endpoint: `http://${address}:3900`,
    /** Takes alloco's grant on the bucket away, or gives it back. */
    grant: (granted: boolean) =>
      cli([
        "bucket",
        granted ? "allow" : "deny",
        "--read",
        "--write",
        "--owner",
        BUCKET,
        "--key",
        "alloco",
      ]),
    remove: (key: string) => aws(["s3", "rm", `s3://${BUCKET}/${PREFIX}/${key}`]),
    /** The upload that wrote an object, as the bucket kept it in the object's metadata. */
    writer: (object: string) =>
      aws([
        "s3api",
        "head-object",
        "--bucket",
        BUCKET,
        "--key",
        object,
        "--query",
        'Metadata."alloco-upload"',
      ]),
    objects: listed("list-objects-v2", "Contents[].Key"),
    incomplete: listed("list-multipart-uploads", "Uploads[].Key"),
  };
});

const destinationOf = (endpoint: string): Destination => ({
  kind: "s3",
  endpoint,
  region: "us-east-1",
  bucket: BUCKET,
  addressing: "path",
  prefix: PREFIX,
  credentials: { accessKeyId: USER, secretAccessKey: Redacted.make(SECRET) },
});

layer(TestStore.platform, { excludeTestServices: true })(
  "Lab: backups to a real S3 bucket",
  (it) => {
    it.effect(
      "backs up to a real bucket, prunes, restores, downloads, and notices a deleted archive",
      () =>
        Lab.live(() =>
          Effect.gen(function* () {
            const bucket = yield* garage;
            const scene = yield* Lab.setUp("/data/eula.txt");
            const unit = yield* Lab.created(scene, Lab.echoGame(scene));
            const files = yield* Files;
            const integrations = yield* Integrations;
            const policies = yield* BackupPolicies;
            const integration = yield* integrations.create(scene.admin, scene.org, {
              name: "garage",
              kind: "s3",
              address: bucket.endpoint,
              accessKeyId: USER,
              credential: Redacted.make(SECRET),
            });
            const policy = yield* policies.create(scene.admin, scene.org, {
              name: "offsite",
              tiers: { last: 2 },
              destination: {
                kind: "s3",
                integrationId: integration.id,
                bucket: BUCKET,
                region: "us-east-1",
                prefix: PREFIX,
                addressing: "path",
              },
            });
            const commits = yield* CommitCoordinator;
            yield* commits.commit(
              SqlClient.SqlClient.use((sql) =>
                Effect.as(
                  sql`UPDATE volume SET backup_policy_id = ${policy.id} WHERE id = ${scene.volume.id}`,
                  { result: undefined },
                ),
              ),
            );
            const backups = yield* Backups;
            const operationRunner = yield* OperationRunner;
            const ran = <E>(submitted: Effect.Effect<Ids.OperationId, E>) =>
              Effect.flatMap(Effect.orDie(submitted), (id) => operationRunner.awaitOperation(id));

            // Over one 16 MiB part even compressed: every archive below goes up multipart.
            const noisy = noise(20 * MiB);
            const upload = yield* files.createUpload(
              scene.admin,
              unit.id,
              "/data/noise.bin",
              noisy.length,
            );
            for (let offset = 0; offset < noisy.length; offset += upload.chunkBytes) {
              const chunk = noisy.subarray(offset, offset + upload.chunkBytes);
              yield* files.appendChunk(scene.admin, upload.id, offset, chunk);
            }
            const landed = yield* ran(files.completeUpload(scene.admin, upload.id));
            assert.strictEqual(landed.state, "done", landed.error ?? "");

            // Three scheduled backups, each of different contents; the policy keeps the last two.
            for (const round of ["one", "two", "three"]) {
              yield* files.writeFile(scene.admin, unit.id, "/data/save.txt", encode(round));
              // The node's own scheduler may hold the volume for a moment: try again then.
              const done = yield* ran(backups.scheduled(scene.volume.id).pipe(Lab.eventually));
              assert.strictEqual(done.state, "done", done.error ?? "");
            }
            const listed = (yield* backups.list(scene.admin, scene.project.id)).value;
            const kept = Arr.filter(listed, (backup) => backup.kind === "scheduled");
            assert.lengthOf(kept, 2);
            const objects = yield* bucket.objects;
            assert.lengthOf(objects, 2);
            // Stored compressed, and checked by HEAD against the ETag Garage completed them with.
            assert.isTrue(Arr.every(objects, Str.endsWith(".tar.zst")), Arr.join(objects, ", "));
            const incomplete = yield* bucket.incomplete;
            assert.deepStrictEqual(incomplete, []);
            // An upload whose last answer is lost knows its object by this name.
            const writers = yield* Effect.forEach(objects, bucket.writer, { concurrency: 1 });
            for (const writer of writers) assert.match(writer, /^(?!None$)\S+$/u);
            assert.notStrictEqual(writers[0], writers[1]);

            // The older one kept holds "two": restored from the bucket, the game starts on it.
            const older = kept[1];
            assert.isDefined(older);
            if (older === undefined) return;
            assert.isAbove(older.sizeBytes ?? 0, 16 * MiB);
            yield* files.writeFile(scene.admin, unit.id, "/data/save.txt", encode("changed"));
            const restored = yield* ran(
              backups.restore(scene.admin, older.id, { keepStopped: false }),
            );
            assert.strictEqual(restored.state, "done", restored.error ?? "");
            const save = yield* files.readFile(scene.admin, unit.id, "/data/save.txt");
            assert.strictEqual(decode(save.content), "two");
            const broker = yield* ConsoleBroker;
            const attached = yield* broker.awaitAttached(unit.id, 10_000);
            assert.isTrue(attached);
            const sent = yield* broker.write(unit.id, "after-restore");
            yield* broker.waitForLine(unit.id, "echo:after-restore", {
              afterSeq: sent,
              timeoutMs: 10_000,
            });
            const checkpoints = yield* (yield* ReadDb).read(
              SqlClient.SqlClient.use(
                (sql) => sql`SELECT checkpoint_json FROM operation_step`.values,
              ),
            );
            assert.notInclude(Arr.join(Arr.map(checkpoints, String), "\n"), "lab-secret-123");

            const archive = yield* backups.download(scene.admin, older.id);
            assert.strictEqual(archive.format, "tar.zst");
            const head = yield* Ref.make<Uint8Array | undefined>(undefined);
            const bytes = yield* Stream.runFold(
              Stream.tap(archive.bytes, (chunk) =>
                Ref.update(head, (first) => first ?? chunk.subarray(0, 4)),
              ),
              () => 0,
              (total, chunk) => total + chunk.length,
            );
            assert.strictEqual(bytes, older.sizeBytes);
            assert.deepStrictEqual([...((yield* Ref.get(head)) ?? [])], [0x28, 0xb5, 0x2f, 0xfd]);

            assert.deepStrictEqual((yield* backups.checkArchives).missing, []);
            const [key] = yield* (yield* ReadDb).read(
              SqlClient.SqlClient.use(
                (sql) => sql`SELECT object_key FROM backup WHERE id = ${older.id}`.values,
              ),
            );
            yield* bucket.remove(String(key?.[0]));
            assert.deepStrictEqual((yield* backups.checkArchives).missing, [older.id]);
            const after = (yield* backups.get(scene.admin, older.id)).value;
            assert.strictEqual(after.state, "missing");

            // A multipart upload whose grant is revoked halfway, swept once the grant is back.
            const store = yield* BackupStore;
            const destination = destinationOf(bucket.endpoint);
            const parted = yield* Deferred.make<void>();
            const resume = yield* Deferred.make<void>();
            const chunk = new Uint8Array(MiB).fill(7);
            const body = Stream.fromIterable(Arr.makeBy(17, () => chunk)).pipe(
              Stream.concat(
                Stream.fromEffectDrain(
                  Deferred.succeed(parted, undefined).pipe(Effect.andThen(Deferred.await(resume))),
                ),
              ),
              Stream.concat(Stream.fromIterable(Arr.makeBy(17, () => chunk))),
            );
            const uploading = yield* Effect.forkChild(
              store.put(destination, "vol_lab/bak_revoked.tar", body).pipe(Effect.flip),
            );
            yield* Deferred.await(parted);
            const incompleteBeforeRevoke = yield* bucket.incomplete;
            assert.lengthOf(incompleteBeforeRevoke, 1);
            yield* bucket.grant(false);
            yield* Deferred.succeed(resume, undefined);
            const failed = yield* Fiber.join(uploading);
            assert.strictEqual(failed._tag, "BackupStoreError");
            // Its abort was refused too: the parts it sent stay in the bucket, billed.
            const incompleteAfterRevoke = yield* bucket.incomplete;
            assert.lengthOf(incompleteAfterRevoke, 1);
            const objectsAfterRevoke = yield* bucket.objects;
            assert.notInclude(objectsAfterRevoke, `${PREFIX}/vol_lab/bak_revoked.tar`);

            yield* bucket.grant(true);
            yield* Lab.eventually(
              Effect.flatMap(
                store.sweepStaging(destination, () => false),
                (swept) =>
                  swept.length === 1 ? Effect.void : Effect.fail(`swept ${swept.length}`),
              ),
              { within: "30 seconds", every: "1 second" },
            );
            const incompleteAfterSweep = yield* bucket.incomplete;
            assert.deepStrictEqual(incompleteAfterSweep, []);
            const again = yield* store.put(destination, "vol_lab/bak_revoked.tar", encode("whole"));
            yield* store.verify(destination, "vol_lab/bak_revoked.tar", again);
            const single = yield* bucket.writer(`${PREFIX}/vol_lab/bak_revoked.tar`);
            assert.match(single, /^(?!None$)\S+$/u);
            yield* Lab.noLockOrderViolations;
          }),
        ),
    );
  },
);
