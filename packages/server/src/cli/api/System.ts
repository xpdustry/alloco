import { Access, Catalog, Ids, System } from "@alloco/contract";
import { Bytes } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import * as Args from "./Args.ts";
import * as Calls from "./Calls.ts";
import { EXIT, stop, usage } from "./Exit.ts";
import * as Render from "./Render.ts";

const yesNo = (value: boolean) => (value ? "yes" : "no");

const PERSON_HEADERS = ["PERSON", "USERNAME", "NODE ADMIN", "DISABLED", "SESSIONS", "CREATED"];

const personRow = (person: System.Person) => [
  person.id,
  person.username,
  yesNo(person.nodeAdmin),
  yesNo(person.disabled),
  String(person.activeSessionCount),
  Render.when(person.createdAt),
];

const showPeople = Render.answer(System.PersonList, (list) =>
  Render.table(PERSON_HEADERS, Arr.map(list.people, personRow)),
);
const showPerson = Render.answer(System.Person, (person) =>
  Render.table(PERSON_HEADERS, [personRow(person)]),
);

const person = Args.argument("person", Ids.PersonId, "Person ID (per_...)");

const passwordFlags = {
  password: Flag.Redacted("password").pipe(
    Flag.withDescription(
      "Account password (prefer --password-stdin to keep it out of process args)",
    ),
    Flag.optional,
  ),
  passwordStdin: Flag.Boolean("password-stdin").pipe(
    Flag.withDescription("Read the password from the first line of stdin"),
    Flag.withDefault(false),
  ),
};

const firstLine = Effect.flatMap(Stdio.Stdio, (stdio) =>
  stdio.stdin.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead),
);

const decodePassword = Schema.decodeUnknownEffect(Access.Password);

const passwordOf = Effect.fn("System.passwordOf")(function* (
  given: Option.Option<Redacted.Redacted<string>>,
  fromStdin: boolean,
) {
  if (Option.isSome(given) === fromStdin) {
    return yield* usage("pass exactly one of --password or --password-stdin");
  }
  const raw = Option.isSome(given)
    ? Redacted.value(given.value)
    : yield* Effect.flatMap(
        firstLine.pipe(
          Effect.catch((error) => stop(EXIT.failed, `error: cannot read stdin: ${error.message}`)),
        ),
        (line) =>
          Option.isNone(line) || line.value === ""
            ? usage("stdin was empty; no password provided")
            : Effect.succeed(line.value),
      );
  return yield* decodePassword(raw).pipe(
    Effect.catch(() => usage("password must be 12 to 1024 characters")),
  );
});

const peopleList = Command.make("list", {}, () =>
  Calls.read((api) => api.system.listPeople(), showPeople),
).pipe(Command.withDescription("List all accounts on the node, oldest first (node admin)"));

const peopleCreate = Command.make(
  "create",
  {
    username: Args.flag("username", Access.Username, "Account username"),
    ...passwordFlags,
    admin: Flag.Boolean("admin").pipe(
      Flag.withDescription("Grant node admin privileges"),
      Flag.withDefault(false),
    ),
    approval: Calls.approval,
  },
  ({ username, password, passwordStdin, admin, approval }) =>
    Effect.gen(function* () {
      const secret = yield* passwordOf(password, passwordStdin);
      const created = yield* Calls.send(approval, (api, headers) =>
        api.system.createPerson({
          headers,
          payload: { username, password: secret, nodeAdmin: admin },
        }),
      );
      yield* showPerson(created);
    }),
).pipe(Command.withDescription("Create a new user account (node admin)"));

const peopleUpdate = Command.make(
  "update",
  {
    person,
    admin: Flag.Boolean("admin").pipe(
      Flag.withDescription("Grant (--admin) or revoke (--no-admin) node admin privileges"),
      Flag.optional,
    ),
    disabled: Flag.Boolean("disable").pipe(
      Flag.withNegation("enable"),
      Flag.withDescription(
        "Disable account and revoke sessions/tokens (--disable), or re-enable (--enable)",
      ),
      Flag.optional,
    ),
    approval: Calls.approval,
  },
  ({ person: id, admin, disabled, approval }) =>
    Effect.gen(function* () {
      if (Option.isNone(admin) && Option.isNone(disabled)) {
        return yield* usage("specify at least one of --admin, --no-admin, --disable, or --enable");
      }
      const updated = yield* Calls.send(approval, (api, headers) =>
        api.system.updatePerson({
          params: { personId: id },
          headers,
          payload: { ...Args.some("nodeAdmin", admin), ...Args.some("disabled", disabled) },
        }),
      );
      yield* showPerson(updated);
    }),
).pipe(Command.withDescription("Update node admin status or disable/enable an account"));

const peopleResetPassword = Command.make(
  "reset-password",
  { person, ...passwordFlags, approval: Calls.approval },
  ({ person: id, password, passwordStdin, approval }) =>
    Effect.gen(function* () {
      const secret = yield* passwordOf(password, passwordStdin);
      yield* Calls.send(approval, (api, headers) =>
        api.system.resetPassword({
          params: { personId: id },
          headers,
          payload: { password: secret },
        }),
      );
      yield* Render.done(`reset password for ${id}; revoked all active sessions`, {
        personId: id,
      });
    }),
).pipe(Command.withDescription("Reset a user's password and revoke all active sessions"));

const peopleRevokeSessions = Command.make(
  "revoke-sessions",
  { person, approval: Calls.approval },
  ({ person: id, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.system.revokePersonSessions({ params: { personId: id }, headers }),
    ).pipe(Effect.andThen(Render.done(`revoked all sessions for ${id}`, { personId: id }))),
).pipe(Command.withDescription("Revoke all sessions for a user (agent tokens remain active)"));

export const people = Command.make("people").pipe(
  Command.withDescription("Manage user accounts (node admin)"),
  Command.withSubcommands([
    peopleList,
    peopleCreate,
    peopleUpdate,
    peopleResetPassword,
    peopleRevokeSessions,
  ]),
);

const SPANS: ReadonlyArray<readonly [string, number, number]> = [
  ["d", 86_400, Infinity],
  ["h", 3600, 24],
  ["m", 60, 60],
  ["s", 1, 60],
];

const uptimeOf = (seconds: number) => {
  const parts = Arr.filter(
    Arr.map(SPANS, ([unit, size, next]) => [Math.floor(seconds / size) % next, unit] as const),
    ([whole]) => whole > 0,
  );
  return parts.length === 0
    ? "0s"
    : Arr.join(
        Arr.map(parts, ([whole, unit]) => `${whole}${unit}`),
        " ",
      );
};

const backupLine = (backup: System.SystemBackup) =>
  `${backup.id} (${backup.kind}, ${Bytes.format(backup.sizeBytes)}, ${Render.when(backup.createdAt)})`;

const containerLine = (container: System.GatewayContainer) =>
  Arr.join(
    [
      container.state,
      ...(container.image === null ? [] : [container.image]),
      ...(container.startedAt === null ? [] : [`since ${Render.when(container.startedAt)}`]),
      ...(container.restartsHeldSince === null
        ? []
        : [`not restarted since ${Render.when(container.restartsHeldSince)}`]),
    ],
    ", ",
  );

const showStatus = Render.answer(System.SystemStatus, (status) => {
  const { config, container } = status.gateway;
  return Render.fields([
    ["version", status.version],
    ["started", Render.when(status.startedAt)],
    ["uptime", uptimeOf(status.uptimeSeconds)],
    ["gateway container", containerLine(container)],
    [
      "gateway config",
      `revision ${Render.orDash(config.appliedRevision)} of ${Render.orDash(config.desiredRevision)}, ${config.failures} failed pushes`,
    ],
    ["last backup", status.lastBackup === null ? "-" : backupLine(status.lastBackup)],
  ]);
});

const BACKUP_HEADERS = ["BACKUP", "KIND", "SIZE", "SHA-256", "CREATED"];

const backupRow = (backup: System.SystemBackup) => [
  backup.id,
  backup.kind,
  Bytes.format(backup.sizeBytes),
  backup.sha256,
  Render.when(backup.createdAt),
];

const showBackups = Render.answer(System.SystemBackupList, (list) =>
  Render.table(BACKUP_HEADERS, Arr.map(list.backups, backupRow)),
);
const showBackup = Render.answer(System.SystemBackup, (backup) =>
  Render.table(BACKUP_HEADERS, [backupRow(backup)]),
);

const systemStatus = Command.make("status", {}, () =>
  Calls.read((api) => api.system.getSystem(), showStatus),
).pipe(Command.withDescription("Show node version, uptime, gateway, and last backup (node admin)"));

const backupsList = Command.make("list", {}, () =>
  Calls.read((api) => api.system.listSystemBackups(), showBackups),
).pipe(Command.withDescription("List stored alloco.db backups, newest first"));

const backupsCreate = Command.make("create", { approval: Calls.approval }, ({ approval }) =>
  Calls.send(approval, (api, headers) => api.system.createSystemBackup({ headers })).pipe(
    Effect.flatMap(showBackup),
  ),
).pipe(Command.withDescription("Create an immediate backup of alloco.db (excludes master.key)"));

const backupsDelete = Command.make(
  "delete",
  {
    backup: Args.argument("backup", Ids.SystemBackupId, "System backup ID (sbk_...)"),
    approval: Calls.approval,
  },
  ({ backup, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.system.deleteSystemBackup({ params: { backupId: backup }, headers }),
    ).pipe(Effect.andThen(Render.done(`deleted ${backup}`, { backupId: backup }))),
).pipe(Command.withDescription("Delete a stored alloco.db backup"));

const backups = Command.make("backups").pipe(
  Command.withDescription("Manage alloco.db database backups"),
  Command.withSubcommands([backupsList, backupsCreate, backupsDelete]),
);

const recordLine = (record: System.SystemUpdateRecord) =>
  Arr.join(
    [
      `${record.updateId}: ${record.stage.replace("_", " ")} to ${record.targetVersion} at ${Render.when(record.updatedAt)}`,
      ...(record.failure === null ? [] : [record.failure]),
    ],
    ", ",
  );

const releaseLine = (release: System.SystemRelease) =>
  `${release.version} (${release.upToDate ? "up to date" : "newer"}), checked ${Render.when(release.checkedAt)}`;

const showUpdate = Render.answer(System.SystemUpdateStatus, (status) =>
  Render.fields([
    ["version", status.version],
    [
      "self-update",
      status.supported ? "supported" : `unsupported: ${status.unsupportedReason ?? "-"}`,
    ],
    ["in progress", yesNo(status.inProgress)],
    ...(status.needsRecovery
      ? [
          [
            "recovery",
            "needed: previous update was interrupted; run `alloco update run` on the host (without --manifest) to finish or roll back",
          ] as const,
        ]
      : []),
    ["last update", status.record === null ? "-" : recordLine(status.record)],
    [
      "latest release",
      status.available === null
        ? "not checked since the node started (alloco system update check)"
        : releaseLine(status.available),
    ],
  ]),
);

const showStarted = Render.answer(System.SystemUpdateStarted, (started) =>
  Render.fields([
    ["update", started.updateId],
    ["to", started.targetVersion],
    ["updater", started.containerId],
    [
      "next",
      "the node restarts within a minute, and rolls back on its own if the new release fails; follow it with alloco system update status",
    ],
  ]),
);

const updateStatus = Command.make("status", {}, () =>
  Calls.read((api) => api.system.getSystemUpdate(), showUpdate),
).pipe(
  Command.withDescription("Show the running version, the last update, and the latest release"),
);

const updateCheck = Command.make("check", {}, () =>
  Calls.read((api) => api.system.checkSystemUpdate(), showUpdate),
).pipe(Command.withDescription("Ask the release feed for the latest release"));

const updateStart = Command.make(
  "start",
  {
    image: Flag.String("image").pipe(
      Flag.withDescription(
        "Digest-pinned image reference confirmed from `alloco system update check`",
      ),
      Flag.optional,
    ),
    approval: Calls.approval,
  },
  ({ image, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.system.startSystemUpdate({ headers, payload: Args.some("allocoImage", image) }),
    ).pipe(Effect.flatMap(showStarted)),
).pipe(
  Command.withDescription(
    "Update the node to the latest checked release: it restarts, and rolls back automatically if readiness fails",
  ),
);

const update = Command.make("update").pipe(
  Command.withDescription("Check for and install alloco releases (node admin)"),
  Command.withSubcommands([updateStatus, updateCheck, updateStart]),
);

const levelText = (entry: System.SystemLogEntry) => Render.orDash(entry.level).padEnd(5);

const showLogs = Render.answer(System.SystemLogsResponse, (page) => [
  ...Arr.flatMap(page.entries, (entry) => [
    `${Render.orDash(entry.timestamp)} ${levelText(entry)} ${entry.message}`,
    ...(entry.cause === null ? [] : [`  ${entry.cause.trimEnd()}`]),
  ]),
  `(${page.counts.error} error, ${page.counts.warn} warn, ${page.counts.info} info, ${page.counts.debug} debug lines match)`,
  ...(page.nextCursor === null ? [] : [`(older: --before '${page.nextCursor}')`]),
]);

const systemLogs = Command.make(
  "logs",
  {
    limit: Flag.Int("limit").pipe(
      Flag.withDescription(
        `Lines to return (default ${System.DEFAULT_SYSTEM_LOG_LIMIT}, up to ${System.MAX_SYSTEM_LOG_LIMIT})`,
      ),
      Flag.mapEffect(
        Args.parse(
          Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: System.MAX_SYSTEM_LOG_LIMIT })),
        ),
      ),
      Flag.optional,
    ),
    levels: Flag.Literals("level", System.SystemLogLevel.literals).pipe(
      Flag.withDescription("Keep only this severity (repeatable; default: all)"),
      Flag.atLeast(0),
    ),
    search: Flag.String("search").pipe(
      Flag.withDescription("Keep lines whose message, annotations, or cause hold this, any case"),
      Flag.optional,
    ),
    before: Args.flag("before", System.SystemLogCursor, "Pagination cursor").pipe(Flag.optional),
  },
  ({ limit, levels, search, before }) =>
    Calls.read(
      (api) =>
        api.system.readSystemLogs({
          query: {
            ...Args.some("limit", limit),
            ...(Arr.isReadonlyArrayNonEmpty(levels) ? { levels } : {}),
            ...Args.some("search", search),
            ...Args.some("before", before),
          },
        }),
      showLogs,
    ),
).pipe(Command.withDescription("Read alloco's own log, newest first (node admin)"));

const showNode = Render.answer(Catalog.NodeIdentitySnapshot, ({ node }) =>
  Render.fields([
    ["name", node.name],
    ["addresses", Arr.join(node.addresses, ", ") || "-"],
  ]),
);

const systemNode = Command.make("node", {}, () =>
  Calls.read((api) => api.catalog.getNode(), showNode),
).pipe(Command.withDescription("Show the node's name and the public addresses ports publish on"));

export const system = Command.make("system").pipe(
  Command.withDescription("Inspect the node, its logs, database backups, and updates"),
  Command.withSubcommands([systemStatus, systemNode, systemLogs, backups, update]),
);
