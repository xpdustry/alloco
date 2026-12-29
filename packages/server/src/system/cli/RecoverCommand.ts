import * as Render from "@alloco/cli/CliRender.ts";
import * as Input from "@alloco/cli/FileInput.ts";
import { newPassword } from "@alloco/cli/PasswordPrompt.ts";
import * as Host from "@alloco/runtime/host/Host.ts";
import * as LogFile from "@alloco/runtime/host/LogFile.ts";
import * as Arr from "effect/Array";
import { Command, Flag } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as BackupManifests from "../BackupManifests.ts";
import * as Doctor from "../Doctor.ts";
import * as Recovery from "../Recovery.ts";
import { OfflineFailed } from "../SystemErrors.ts";
import { usage } from "./Failure.ts";
import { backupsDir, dataDir, valued, volumesDir } from "./Flags.ts";
import { fields, type JsonSetting, orDash, print, when } from "./Output.ts";

const STDIN = Option.some(Input.STDIN);

const resetPassword = (json: JsonSetting) =>
  Command.make(
    "reset-password",
    {
      dataDir,
      username: valued("username", "NAME", "Account username to reset"),
      ...Input.secretFlags("password", "the new password"),
    },
    (args) =>
      Effect.gen(function* () {
        const { file, env } = args;
        const isNamed = Option.isSome(file) || Option.isSome(env);
        const password =
          !isNamed && (yield* Render.InteractiveIn)
            ? yield* newPassword
            : yield* Input.requiredSecret("password", { file: isNamed ? file : STDIN, env });
        const reset = yield* Recovery.resetPassword({
          dataDir: args.dataDir,
          username: args.username,
          password,
        });
        yield* print(json, reset, (done) => [
          `password updated for ${args.username}`,
          `revoked ${done.sessionsRevoked} session(s)${done.reenabled ? "; account re-enabled" : ""}`,
        ]);
      }),
  ).pipe(
    Command.withDescription(
      "Reset a user's password offline, revoke sessions, and re-enable the account",
    ),
  );

const backupLine = ({
  id,
  kind,
  createdAt,
}: Pick<BackupManifests.Manifest, "id" | "kind" | "createdAt">) =>
  `${id}  ${kind}  ${when(createdAt)}`;

const listBackups = Effect.fn("RecoverCommand.listBackups")(function* (dir: string) {
  const { manifests, broken } = yield* BackupManifests.readLocal(dir);
  for (const manifest of manifests) yield* Console.log(backupLine(manifest));
  for (const name of broken) yield* Console.error(`cannot read ${dir}/${name}`);
  return yield* usage("pass one of the backups with --backup");
});

const restoreDb = (json: JsonSetting) =>
  Command.make(
    "restore-db",
    {
      dataDir,
      backupsDir,
      volumesDir,
      backup: valued(
        "backup",
        "ID|PATH",
        "System backup ID or file path to restore. Without it, the command lists the backups",
      ).pipe(Flag.optional),
      revokeCredentials: Flag.Boolean("revoke-credentials").pipe(
        Flag.withDescription(
          "Revoke every session and API token, and withdraw every pending invite, in the restored database; accounts, passwords and roles stay as the backup has them",
        ),
        Flag.withDefault(false),
      ),
    },
    (args) =>
      Effect.gen(function* () {
        if (Option.isNone(args.backup)) return yield* listBackups(args.backupsDir);
        const restored = yield* Recovery.restoreDatabase({ ...args, backup: args.backup.value });
        yield* print(json, restored, (done) => [
          ...fields([
            ["restored", done.backup],
            ["sha256", done.sha256],
            ["installation", done.installationId],
            ["previous", orDash(done.previous)],
            [
              "quota ids",
              done.firstQuotaProject === null
                ? "-"
                : `new volumes from ${done.firstQuotaProject}, past every directory in the volumes directory`,
            ],
            ...(done.revoked === null
              ? []
              : [
                  [
                    "revoked",
                    `${done.revoked.sessions} session(s), ${done.revoked.tokens} API token(s), ${done.revoked.invites} invite(s)`,
                  ] as const,
                ]),
          ]),
          ...done.remaining.flatMap(problemLines),
          ...(done.replaced === null ? [] : problemLines(replacedProblem(done.replaced))),
          ...(done.revoked === null ? problemLines(credentialsProblem) : []),
          ...problemLines(accountsProblem),
        ]);
      }),
  ).pipe(
    Command.withDescription("Verify and restore alloco.db from a system backup while stopped"),
  );

const credentialsProblem = {
  what: "The restored database signs in every session, API token and invite it knew when the backup was taken, including any revoked since.",
  fix: "run restore-db again with --revoke-credentials before starting alloco, then sign in again (reset-password if need be)",
};

const accountsProblem = {
  what: "The restored database holds every account as it was when the backup was taken, whatever --revoke-credentials did: its password of then, enabled again if disabled or removed since, with the roles and memberships, the node's included, it had.",
  fix: "before starting alloco, `alloco recover reset-password` every account whose password changed since; once it runs, review Node → People and each organization's members, and disable or demote what changed since",
};

const replacedProblem = (installation: string) => ({
  what: `Containers from installation ${installation} may still be on this host. Its gateway can block ports 80 and 443.`,
  fix: `alloco node clear --installation ${installation}`,
});

const problemLines = (problem: { readonly what: string; readonly fix: string }) => [
  `! ${problem.what}`,
  `  fix: ${problem.fix}`,
];

const doctor = (json: JsonSetting) =>
  Command.make("doctor", { dataDir, backupsDir }, (args) =>
    Effect.gen(function* () {
      const report = yield* Doctor.examine(args);
      yield* print(json, report, ({ problems, ...found }) => [
        ...fields([
          ["data", found.dataDir],
          ["node", found.isRunning ? "running" : "not running"],
          ["database", found.database],
          ["installation", orDash(found.installationId)],
          ["backups", String(found.backups.length)],
        ]),
        ...Arr.map(found.backups, backupLine),
        ...(problems.length === 0
          ? ["ok: no problems found. If the node does not start, run `alloco node logs`"]
          : problems.flatMap(problemLines)),
      ]);
      const { length } = report.problems;
      if (length === 0) return;
      return yield* OfflineFailed.make({ detail: `${length} problem(s) in ${args.dataDir}` });
    }),
  ).pipe(
    Command.withDescription(
      "Say what is wrong with a data directory, and change nothing (exits 1 if there are problems)",
    ),
  );

const logs = Command.make(
  "logs",
  {
    dataDir,
    tail: Flag.Int("tail").pipe(
      Flag.filter(
        (count) => count > 0,
        () => "--tail requires a positive number of lines",
      ),
      Flag.withDescription("Only the last N lines"),
      Flag.withMetavar("N"),
      Flag.optional,
    ),
  },
  (args) =>
    Effect.gen(function* () {
      const lines = yield* LogFile.read(`${args.dataDir}/${LogFile.DIRECTORY}`);
      const shown = Option.match(args.tail, {
        onNone: () => lines,
        onSome: (count) => Arr.takeRight(lines, count),
      });
      for (const line of shown) yield* Console.log(line);
    }),
).pipe(Command.withDescription("Print the node's own log"));

export const recoverCommand = (json: JsonSetting) =>
  Command.make("recover").pipe(
    Command.withDescription("Repair a stopped node's data directory offline"),
    Command.withSubcommands([
      Command.provide(resetPassword(json), Host.layer()),
      Command.provide(restoreDb(json), Host.layer()),
      Command.provide(doctor(json), Host.layer()),
      logs,
    ]),
  );
