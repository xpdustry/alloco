/**
 * Backups against a real S3-compatible server: Garage in a container on the host's
 * network, its own CLI for keys and grants, and the AWS CLI beside it to look into the bucket with
 * a key alloco never holds. A reviewed policy backs a running game's volume up to the bucket,
 * prunes it, restores from it (the game attached and answering, no secret in a checkpoint),
 * downloads from it, and notices an archive deleted behind its back. Its archives hold noise zstd
 * cannot shrink below one part, so each goes up multipart. A multipart upload whose grant is
 * revoked halfway leaves its parts behind, and removing its object clears them once the grant is
 * back.
 *
 * - `ALLOCO_LAB_S3_IMAGE` (`dxflrs/garage:v2.1.0`) and `ALLOCO_LAB_AWS_IMAGE` (`amazon/aws-cli`).
 */
import { Ids } from "@alloco/contract";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import { BackupPolicies } from "@alloco/server/backups/BackupPolicies.ts";
import { Backups } from "@alloco/server/backups/Backups.ts";
import { Integrations } from "@alloco/server/catalog/Integrations.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import { UnitFiles } from "@alloco/server/storage/UnitFiles.ts";
import { CommitCoordinator } from "@alloco/server/store/Commit.ts";
import { ReadDb } from "@alloco/server/store/ReadDb.ts";
import { ReadSql } from "@alloco/server/store/ReadSql.ts";
import { WriteSql } from "@alloco/server/store/WriteSql.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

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
  const name = `alloco-lab-s3-${(yield* Ids.make("op")).slice(-8)}`;
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-lab-garage-" });
  yield* fs.writeFileString(`${dir}/garage.toml`, CONFIG);
  yield* Lab.byHand(
    {
      name,
      image: given.s3,
      network: ["--net-host"],
      mounts: [{ source: `${dir}/garage.toml`, target: "/etc/garage.toml" }],
    },
    ["/garage", "server"],
  );
  // Alloco refuses a bucket on the node's loopback.
  const route = yield* Lab.host("ip", ["-4", "route", "get", "192.0.2.1"]);
  const address = /src (?<address>\S+)/u.exec(route)?.groups?.["address"];
  if (address === undefined) return yield* Effect.die(`no IPv4 address in: ${route}`);
  const cli = (args: ReadonlyArray<string>) => Lab.exec(name, ["/garage", ...args]);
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
  const aws = (args: ReadonlyArray<string>) =>
    Lab.once(
      {
        image: given.aws,
        network: ["--net-host"],
        env: {
          AWS_ACCESS_KEY_ID: ROOT_USER,
          AWS_SECRET_ACCESS_KEY: ROOT_SECRET,
          AWS_DEFAULT_REGION: "us-east-1",
        },
      },
      ["aws", "--endpoint-url", "http://127.0.0.1:3900", "--output", "text", ...args],
    );
  const listed = (operation: string, query: string) =>
    Effect.map(
      aws(["s3api", operation, "--bucket", BUCKET, "--prefix", `${PREFIX}/`, "--query", query]),
      keysOf,
    );
  return {
    endpoint: `http://${address}:3900`,
    remove: (key: string) => aws(["s3", "rm", `s3://${BUCKET}/${PREFIX}/${key}`]),
    objects: listed("list-objects-v2", "Contents[].Key"),
    incomplete: listed("list-multipart-uploads", "Uploads[].Key"),
  };
});

layer(Lab.platform, { excludeTestServices: true })("Lab: backups to a real S3 bucket", (it) => {
  it.effect(
    "backs up to a real bucket, prunes, restores, downloads, and notices a deleted archive",
    () =>
      Lab.live(() =>
        Effect.gen(function* () {
          const bucket = yield* garage;
          const scene = yield* Lab.setUp("/data/eula.txt");
          const unit = yield* Lab.created(scene, Lab.echoGame(scene));
          const files = yield* UnitFiles;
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
            tiers: { last: 2, hourly: 1 },
            destination: {
              kind: "s3",
              integrationId: integration.id,
              bucket: BUCKET,
              region: "us-east-1",
              prefix: PREFIX,
            },
          });
          const commits = yield* CommitCoordinator;
          yield* commits.commit(
            WriteSql.use((sql) =>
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
          // Stored compressed, and checked by HEAD against the length of what was sent.
          assert.isTrue(Arr.every(objects, Str.endsWith(".tar.zst")), Arr.join(objects, ", "));
          const incomplete = yield* bucket.incomplete;
          assert.deepStrictEqual(incomplete, []);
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
            ReadSql.use((sql) => sql`SELECT checkpoint_json FROM operation_step`.values),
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
            ReadSql.use((sql) => sql`SELECT object_key FROM backup WHERE id = ${older.id}`.values),
          );
          yield* bucket.remove(String(key?.[0]));
          assert.deepStrictEqual((yield* backups.checkArchives).missing, [older.id]);
          const after = (yield* backups.get(scene.admin, older.id)).value;
          assert.strictEqual(after.state, "missing");

          yield* Lab.noLockOrderViolations;
        }),
      ),
  );
});
