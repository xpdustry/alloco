import * as Arr from "effect/Array";
import { Command, Flag } from "effect/cli";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import * as SelfContainersLayer from "#engine/SelfContainers.ts";
import * as Host from "#host/Host.ts";
import * as LogFile from "#host/LogFile.ts";
import * as Doctor from "#system/Doctor.ts";
import * as DoctorNode from "#system/DoctorNode.ts";
import * as Recovery from "#system/Recovery.ts";

import { OfflineFailed, usage } from "./Failure.ts";
import { backupsDir, dataDir, valued, volumesDir } from "./Flags.ts";
import { fields, type JsonSetting, orDash, print, when } from "./Output.ts";

const lineOf = (text: string) => Str.replace(/\r?\n$/u, "")(text);

const readPassword = Effect.fn("RecoverCommand.readPassword")(function* (
  file: Option.Option<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const stdio = yield* Stdio.Stdio;
  const text = Option.isSome(file)
    ? yield* fs.readFileString(file.value)
    : yield* stdio.stdin.pipe(Stream.decodeText, Stream.mkString);
  const password = lineOf(text);
  if (password === "") return yield* usage("new password cannot be empty");
  return Redacted.make(password);
});

const resetPassword = (json: JsonSetting) =>
  Command.make(
    "reset-password",
    {
      dataDir,
      username: valued("username", "NAME", "Account username to reset"),
      passwordFile: valued(
        "password-file",
        "PATH",
        "File containing the new password (default: read from stdin)",
      ).pipe(Flag.optional),
    },
    (args) =>
      Effect.gen(function* () {
        const password = yield* readPassword(args.passwordFile);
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

const restoreDb = (json: JsonSetting) =>
  Command.make(
    "restore-db",
    {
      dataDir,
      backupsDir,
      volumesDir,
      backup: valued("backup", "ID|PATH", "System backup ID or file path to restore"),
      revokeCredentials: Flag.Boolean("revoke-credentials").pipe(
        Flag.withDescription(
          "Revoke every session and API token, and withdraw every pending invite, in the restored database; accounts, passwords and roles stay as the backup has them",
        ),
        Flag.withDefault(false),
      ),
    },
    (args) =>
      Recovery.restoreDatabase(args).pipe(
        Effect.flatMap((restored) =>
          print(json, restored, (done) => [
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
              ["id counter", Recovery.idCounterLine(done)],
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
          ]),
        ),
      ),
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
  fix: `docker rm -f $(docker ps -aq --filter label=alloco.installation=${installation})`,
});

const problemLines = (problem: { readonly what: string; readonly fix: string }) => [
  `! ${problem.what}`,
  `  fix: ${problem.fix}`,
];

const databaseLine = (database: Doctor.Report["database"]) =>
  database.state === "present"
    ? `${database.integrity.join("; ")}, schema ${database.schemaVersion ?? "-"}`
    : database.state;

const containerLine = (container: DoctorNode.Report["container"]) => {
  if (container === null) return "- (not checked: pass the Docker socket to check it)";
  if (container.state !== "found") return `${container.name} ${container.state}`;
  return `${container.name}, restart ${orDash(container.restartPolicy)}, \`docker logs\` until ${when(container.dockerLogEndsAt)}`;
};

const describe = (report: Doctor.Report): ReadonlyArray<string> => [
  ...fields([
    ["data", report.dataDir],
    [
      "lock",
      report.lock === "held"
        ? "held (alloco is running)"
        : "free (no node runs: once recovered, `docker start` its container to bring it back)",
    ],
    ["updater lock", report.updaterLock === "held" ? "held (an update or install runs)" : "free"],
    ["update", report.update === null ? "-" : `${report.update.updateId} ${report.update.stage}`],
    ["database", databaseLine(report.database)],
    ["installation", orDash(report.database.installationId)],
    ["key ring", report.keyRing.present ? orDash(report.keyRing.mode) : "missing"],
    [
      "volumes",
      report.volumes === null
        ? "-"
        : `${report.volumes.checked} checked, ${report.volumes.missing} missing`,
    ],
    ["backups", String(report.backups.length)],
    ["container", containerLine(report.node.container)],
    [
      "log",
      `${report.node.log.dir}, last line ${when(report.node.log.newestAt)} (\`${DoctorNode.logsCommand}\`)`,
    ],
  ]),
  ...report.backups.map(
    (backup) =>
      `  ${backup.id}  ${backup.kind}  ${when(backup.createdAt)}${backup.archive === "present" ? "" : `  (${backup.archive})`}`,
  ),
  ...(report.problems.length === 0
    ? ["ok: no problems found"]
    : report.problems.flatMap(problemLines)),
];

const socket = valued(
  "socket",
  "PATH",
  "Docker socket path, to check the node's container too (or ALLOCO_DOCKER_SOCKET)",
).pipe(Flag.withFallbackConfig(Config.NonEmptyString("ALLOCO_DOCKER_SOCKET")), Flag.optional);

const doctor = (json: JsonSetting) =>
  Command.make("doctor", { dataDir, backupsDir, socket }, (args) =>
    Effect.gen(function* () {
      const report = yield* Option.match(args.socket, {
        onNone: () => Doctor.examine(args),
        onSome: (socketPath) =>
          // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the entry point: the engine socket is a flag.
          Doctor.examine(args).pipe(Effect.provide(SelfContainersLayer.layer({ socketPath }))),
      });
      yield* print(json, report, describe);
      if (report.problems.length > 0) {
        return yield* OfflineFailed.make({
          detail: `${report.problems.length} problem(s) in ${args.dataDir}`,
        });
      }
    }),
  ).pipe(
    Command.withDescription(
      "Inspect a data directory without modifying it (exits 1 if issues found)",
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
).pipe(
  Command.withDescription("Print the node's own log, including entries missing from `docker logs`"),
);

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
