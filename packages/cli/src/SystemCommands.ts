import { Access, Bytes, Catalog, Ids, System } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import * as Calls from "./ApiCalls.ts";
import * as Args from "./CliArgs.ts";
import { EXIT, stop, usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import { dockerHub } from "./DockerHubCommands.ts";
import { masterKey } from "./MasterKeyCommands.ts";
import { restart, settings } from "./NodeSettingsCommands.ts";
import { offsite } from "./OffsiteBackupCommands.ts";
import { starts } from "./StartSettingsCommands.ts";

const yesNo = (value: boolean) => (value ? "yes" : "no");

const PERSON_HEADERS = ["PERSON", "USERNAME", "NODE ROLE", "DISABLED", "SESSIONS", "CREATED"];

const personRow = (person: System.Person) => [
  person.id,
  person.username,
  person.nodeMembership === null ? "-" : Args.roleName(person.nodeMembership.roleId),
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
).pipe(
  Command.withDescription(
    "List all accounts on the node, oldest first, with the role each holds on it (members.read)",
  ),
);

const peopleCreate = Command.make(
  "create",
  {
    username: Args.flag("username", Access.Username, "Account username"),
    ...passwordFlags,
  },
  ({ username, password, passwordStdin }) =>
    Effect.gen(function* () {
      const secret = yield* passwordOf(password, passwordStdin);
      const created = yield* Calls.send((api) =>
        api.system.createPerson({
          payload: { username, password: secret },
        }),
      );
      yield* showPerson(created);
    }),
).pipe(
  Command.withDescription(
    "Create a user account holding nothing; grant it a role with alloco member grant (people.manage)",
  ),
);

const peopleUpdate = Command.make(
  "update",
  {
    person,
    disabled: Flag.Boolean("disable").pipe(
      Flag.withNegation("enable"),
      Flag.withDescription(
        "Disable account and revoke sessions/tokens (--disable), or re-enable (--enable)",
      ),
      Flag.optional,
    ),
  },
  ({ person: id, disabled }) =>
    Effect.gen(function* () {
      if (Option.isNone(disabled)) return yield* usage("pass --disable or --enable");
      const updated = yield* Calls.send((api) =>
        api.system.updatePerson({
          params: { personId: id },
          payload: { disabled: disabled.value },
        }),
      );
      yield* showPerson(updated);
    }),
).pipe(
  Command.withDescription(
    "Disable or re-enable an account (people.manage); its node role changes with alloco member",
  ),
);

const peopleResetPassword = Command.make(
  "reset-password",
  { person, ...passwordFlags },
  ({ person: id, password, passwordStdin }) =>
    Effect.gen(function* () {
      const secret = yield* passwordOf(password, passwordStdin);
      yield* Calls.send((api) =>
        api.system.resetPassword({
          params: { personId: id },
          payload: { password: secret },
        }),
      );
      yield* Render.done(`reset password for ${id}; revoked all active sessions`, {
        personId: id,
      });
    }),
).pipe(
  Command.withDescription(
    "Reset a user's password and revoke all active sessions (people.impersonate, signed in as a person: never with a token)",
  ),
);

const peopleRevokeSessions = Command.make("revoke-sessions", { person }, ({ person: id }) =>
  Calls.send((api) => api.system.revokePersonSessions({ params: { personId: id } })).pipe(
    Effect.andThen(Render.done(`revoked all sessions for ${id}`, { personId: id })),
  ),
).pipe(
  Command.withDescription(
    "Revoke all sessions for a user; agent tokens remain active (people.manage)",
  ),
);

export const people = Command.make("people").pipe(
  Command.withDescription("Manage user accounts (Access on the node)"),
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
).pipe(Command.withDescription("Show node version, uptime, gateway, and last backup (node.read)"));

const backupsList = Command.make("list", {}, () =>
  Calls.read((api) => api.system.listSystemBackups(), showBackups),
).pipe(Command.withDescription("List stored alloco.db backups, newest first"));

const backupsCreate = Command.make("create", {}, () =>
  Calls.send((api) => api.system.createSystemBackup()).pipe(Effect.flatMap(showBackup)),
).pipe(Command.withDescription("Create an immediate backup of alloco.db (excludes master.key)"));

const backupsDelete = Command.make(
  "delete",
  {
    backup: Args.argument("backup", Ids.SystemBackupId, "System backup ID (sbk_...)"),
  },
  ({ backup }) =>
    Calls.send((api) => api.system.deleteSystemBackup({ params: { backupId: backup } })).pipe(
      Effect.andThen(Render.done(`deleted ${backup}`, { backupId: backup })),
    ),
).pipe(Command.withDescription("Delete a stored alloco.db backup"));

const backups = Command.make("backups").pipe(
  Command.withDescription("Manage alloco.db database backups"),
  Command.withSubcommands([backupsList, backupsCreate, backupsDelete, offsite]),
);

const recordLine = (record: System.SystemUpdateRecord) =>
  Arr.join(
    [
      record.kind === "restart"
        ? `${record.updateId}: restart ${record.stage.replace("_", " ")} at ${Render.when(record.updatedAt)}`
        : `${record.updateId}: ${record.stage.replace("_", " ")} to ${record.targetVersion} at ${Render.when(record.updatedAt)}`,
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
            "interrupted. Run `alloco update status` on the host for the command that resumes it.",
          ] as const,
        ]
      : []),
    ["last update or restart", status.record === null ? "-" : recordLine(status.record)],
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
  Command.withDescription(
    "Show the running version, the last update or restart, and the latest release",
  ),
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
  },
  ({ image }) =>
    Calls.send((api) =>
      api.system.startSystemUpdate({ payload: Args.some("allocoImage", image) }),
    ).pipe(Effect.flatMap(showStarted)),
).pipe(
  Command.withDescription(
    "Update the node to the latest checked release: it restarts, and rolls back automatically if readiness fails",
  ),
);

const update = Command.make("update").pipe(
  Command.withDescription("Check for and install alloco releases (node.settings to install)"),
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
      Flag.withDescription(
        "Case-insensitive substring matched against log message, annotations, or cause",
      ),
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
).pipe(Command.withDescription("Read alloco's own log, newest first (node.read)"));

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
  Command.withDescription(
    "Inspect the node, its settings, logs, database backups, master key, updates and restarts",
  ),
  Command.withSubcommands([
    systemStatus,
    systemNode,
    settings,
    restart,
    systemLogs,
    starts,
    dockerHub,
    backups,
    masterKey,
    update,
  ]),
);
