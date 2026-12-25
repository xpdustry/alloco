/** The S3 bucket that receives a copy of every `alloco.db` backup. */
import { System } from "@alloco/contract";
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as Calls from "./ApiCalls.ts";
import * as Args from "./CliArgs.ts";
import { CliExit, EXIT, usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Input from "./FileInput.ts";

const S3 = System.SystemBackupS3.fields;

export const destinationLine = (destination: System.SystemBackupS3 | null) =>
  destination === null
    ? "- (backups stay on this node)"
    : `s3://${destination.bucket}/${destination.prefix} at ${destination.endpoint} (${destination.region}, ${destination.addressing} style, key ${destination.accessKeyId})`;

const showStatus = Render.answer(System.OffsiteBackups, (offsite) =>
  Render.fields([
    ["destination", destinationLine(offsite.destination)],
    ...(offsite.destination === null
      ? []
      : ([
          ["folder", offsite.folder],
          ["checked", Render.when(offsite.checkedAt)],
          ["copies", String(offsite.copies)],
          [
            "newest",
            offsite.newest === null
              ? "-"
              : `${offsite.newest.id} (${offsite.newest.kind}, ${Render.when(offsite.newest.createdAt)})`,
          ],
          [
            "problem",
            offsite.problem === null
              ? "-"
              : `${offsite.problem.detail} (since ${Render.when(offsite.problem.since)})`,
          ],
        ] as const)),
  ]),
);

const status = Command.make("status", {}, () =>
  Calls.read((api) => api.system.getOffsiteBackups(), showStatus),
).pipe(
  Command.withDescription(
    "Show where copies go, the newest one, and why the last upload failed if it did (node.read)",
  ),
);

const set = Command.make(
  "set",
  {
    endpoint: Args.flag("endpoint", S3.endpoint, "S3 address, such as https://s3.example.com").pipe(
      Flag.optional,
    ),
    region: Args.flag("region", S3.region, "S3 region").pipe(Flag.optional),
    bucket: Args.flag("bucket", S3.bucket, "S3 bucket name").pipe(Flag.optional),
    prefix: Args.flag(
      "prefix",
      S3.prefix,
      "Folder inside the bucket; the installation ID is added below it",
    ).pipe(Flag.optional),
    addressing: Flag.Literals("addressing", S3.addressing.literals).pipe(
      Flag.withDescription("S3 URL style (default: path)"),
      Flag.optional,
    ),
    accessKeyId: Args.flag("access-key-id", S3.accessKeyId, "S3 access key ID").pipe(Flag.optional),
    ...Input.secretFlags("secret-access-key", "the S3 secret access key"),
    revision: Args.revision,
  },
  (args) =>
    Effect.gen(function* () {
      const secret = yield* Input.secret("secret-access-key", { file: args.file, env: args.env });
      const current = yield* Calls.send((api) => api.system.getNodeSettings());
      const before = Option.fromNullishOr(current.systemBackupS3);
      const { endpoint, region, bucket, accessKeyId } = {
        endpoint: Option.orElse(args.endpoint, () => Option.map(before, (s3) => s3.endpoint)),
        region: Option.orElse(args.region, () => Option.map(before, (s3) => s3.region)),
        bucket: Option.orElse(args.bucket, () => Option.map(before, (s3) => s3.bucket)),
        accessKeyId: Option.orElse(args.accessKeyId, () =>
          Option.map(before, (s3) => s3.accessKeyId),
        ),
      };
      if (
        Option.isNone(endpoint) ||
        Option.isNone(region) ||
        Option.isNone(bucket) ||
        Option.isNone(accessKeyId)
      ) {
        return yield* usage(
          "the first time, pass --endpoint, --region, --bucket, --access-key-id and --secret-access-key-file or --secret-access-key-env",
        );
      }
      yield* Calls.send((api) =>
        api.system.updateNodeSettings({
          payload: {
            revision: Option.getOrElse(args.revision, () => current.revision),
            systemBackupS3: {
              endpoint: endpoint.value,
              region: region.value,
              bucket: bucket.value,
              accessKeyId: accessKeyId.value,
              prefix: Option.getOrElse(args.prefix, () =>
                Option.match(before, { onNone: () => "", onSome: (s3) => s3.prefix }),
              ),
              addressing: Option.getOrElse(args.addressing, () =>
                Option.match(before, {
                  onNone: () => "path" as const,
                  onSome: (s3) => s3.addressing,
                }),
              ),
              ...Args.some("secretAccessKey", Option.map(secret, Redacted.value)),
            },
          },
        }),
      );
      yield* Effect.flatMap(
        Calls.send((api) => api.system.getOffsiteBackups()),
        showStatus,
      );
    }),
).pipe(
  Command.withDescription(
    "Copy every alloco.db backup to an S3 bucket; unset flags keep their value. master.key is never uploaded (node.settings)",
  ),
);

const clear = Command.make("clear", { revision: Args.revision }, ({ revision }) =>
  Calls.revise(
    revision,
    (api) => Effect.map(api.system.getNodeSettings(), (read) => read.revision),
    (api, based) =>
      api.system.updateNodeSettings({ payload: { revision: based, systemBackupS3: null } }),
  ).pipe(
    Effect.andThen(
      Render.done("stopped copying backups off the node; copies in the bucket stay there"),
    ),
  ),
).pipe(Command.withDescription("Stop copying backups to the bucket (node.settings)"));

const showCopies = Render.answer(System.SystemBackupList, ({ backups }) =>
  Render.table(
    ["BACKUP", "KIND", "SHA-256", "CREATED"],
    backups.map((copy) => [copy.id, copy.kind, copy.sha256, Render.when(copy.createdAt)]),
  ),
);

const list = Command.make("list", {}, () =>
  Calls.read((api) => api.system.listOffsiteBackups(), showCopies),
).pipe(Command.withDescription("List the copies in the bucket now, newest first (node.read)"));

const showTest = Render.answer(System.OffsiteTest, (test) => [
  test.ok ? "ok: alloco can write, read, list and delete in the bucket" : `failed: ${test.detail}`,
]);

const test = Command.make("test", {}, () =>
  Effect.gen(function* () {
    const result = yield* Calls.send((api) => api.system.testOffsiteBackups());
    yield* showTest(result);
    if (!result.ok) return yield* CliExit.make({ code: EXIT.failed });
  }),
).pipe(
  Command.withDescription(
    "Write, read, list and delete a small object in the bucket; exits 1 if any of it fails (node.settings)",
  ),
);

export const offsite = Command.make("offsite").pipe(
  Command.withDescription("Copy alloco.db backups to an S3 bucket off this node"),
  Command.withSubcommands([status, list, set, clear, test]),
);
