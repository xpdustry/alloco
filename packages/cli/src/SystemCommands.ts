import { Access, Bytes, Catalog, Ids, System } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as Calls from "./ApiCalls.ts";
import * as Args from "./CliArgs.ts";
import { usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Res from "./CliResource.ts";
import { dockerHub } from "./DockerHubCommands.ts";
import * as Input from "./FileInput.ts";
import { masterKey } from "./MasterKeyCommands.ts";
import { restart, settings } from "./NodeSettingsCommands.ts";
import { offsite } from "./OffsiteBackupCommands.ts";
import { givenOr, newPassword } from "./PasswordPrompt.ts";
import { starts } from "./StartSettingsCommands.ts";

const yesNo = (value: boolean) => (value ? "yes" : "no");

const peoplePresenter = Render.presenter({
  item: System.Person,
  list: System.PersonList,
  items: (l) => l.people,
  headers: ["PERSON", "USERNAME", "NODE ROLE", "DISABLED", "SESSIONS", "CREATED"],
  row: (p) => [
    p.id,
    p.username,
    p.nodeMembership === null ? "-" : Args.roleName(p.nodeMembership.roleId),
    yesNo(p.disabled),
    String(p.activeSessionCount),
    Render.when(p.createdAt),
  ],
});

const person = Args.argument("person", Ids.PersonId, "Person ID (per_...)");
const passwordFlags = Input.secretFlags("password", "the account's password");
const decodePassword = Schema.decodeUnknownEffect(Access.Password);

const passwordOf = Effect.fn("System.passwordOf")(function* (source: Input.SecretSource) {
  const given = yield* givenOr(source, newPassword);
  return yield* decodePassword(Redacted.value(given)).pipe(
    Effect.catch(() => usage("password must be 12 to 1024 characters")),
  );
});

export const people = Res.group("people", "Manage user accounts (Access on the node)", [
  Res.readCmd(
    "list",
    "List all accounts on the node, oldest first, with the role each holds on it (members.read)",
    {},
    (api) => api.system.listPeople(),
    peoplePresenter.list,
  ),
  Command.make(
    "create",
    { username: Args.flag("username", Access.Username, "Account username"), ...passwordFlags },
    ({ username, file, env }) =>
      Effect.gen(function* () {
        const secret = yield* passwordOf({ file, env });
        const created = yield* Calls.send((api) =>
          api.system.createPerson({ payload: { username, password: secret } }),
        );
        yield* peoplePresenter.one(created);
      }),
  ).pipe(
    Command.withDescription(
      "Create a user account holding nothing; grant it a role with alloco member grant (people.manage)",
    ),
  ),
  Command.make(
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
      Option.isNone(disabled)
        ? usage("pass --disable or --enable")
        : Calls.send((api) =>
            api.system.updatePerson({
              params: { personId: id },
              payload: { disabled: disabled.value },
            }),
          ).pipe(Effect.flatMap(peoplePresenter.one)),
  ).pipe(
    Command.withDescription(
      "Disable or re-enable an account (people.manage); its node role changes with alloco member",
    ),
  ),
  Command.make("reset-password", { person, ...passwordFlags }, ({ person: id, file, env }) =>
    Effect.gen(function* () {
      const secret = yield* passwordOf({ file, env });
      yield* Calls.send((api) =>
        api.system.resetPassword({ params: { personId: id }, payload: { password: secret } }),
      );
      yield* Render.done(`reset password for ${id}; revoked all active sessions`, { personId: id });
    }),
  ).pipe(
    Command.withDescription(
      "Reset a user's password and revoke all active sessions (people.impersonate, signed in as a person: never with a token)",
    ),
  ),
  Res.deleteCmd(
    "revoke-sessions",
    "Revoke all sessions for a user; agent tokens remain active (people.manage)",
    { person },
    (api, { person: id }) => api.system.revokePersonSessions({ params: { personId: id } }),
    ({ person: id }) => [`revoked all sessions for ${id}`, { personId: id }],
  ),
]);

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
        Arr.map(parts, ([w, u]) => `${w}${u}`),
        " ",
      );
};

const backupLine = (b: System.SystemBackup) =>
  `${b.id} (${b.kind}, ${Bytes.format(b.sizeBytes)}, ${Render.when(b.createdAt)})`;

const containerLine = (c: System.GatewayContainer) =>
  Arr.join(
    [
      c.state,
      ...(c.image === null ? [] : [c.image]),
      ...(c.startedAt === null ? [] : [`since ${Render.when(c.startedAt)}`]),
      ...(c.restartsHeldSince === null
        ? []
        : [`not restarted since ${Render.when(c.restartsHeldSince)}`]),
    ],
    ", ",
  );

const showStatus = Render.fieldsAnswer(System.SystemStatus, (status) => {
  const { config, container } = status.gateway;
  return [
    ["version", status.version],
    ["started", Render.when(status.startedAt)],
    ["uptime", uptimeOf(status.uptimeSeconds)],
    ["gateway container", containerLine(container)],
    [
      "gateway config",
      `revision ${Render.orDash(config.appliedRevision)} of ${Render.orDash(config.desiredRevision)}, ${config.failures} failed pushes`,
    ],
    ["last backup", status.lastBackup === null ? "-" : backupLine(status.lastBackup)],
  ];
});

const systemBackups = Render.presenter({
  item: System.SystemBackup,
  list: System.SystemBackupList,
  items: (l) => l.backups,
  headers: ["BACKUP", "KIND", "SIZE", "SHA-256", "CREATED"],
  row: (b) => [b.id, b.kind, Bytes.format(b.sizeBytes), b.sha256, Render.when(b.createdAt)],
});

const backups = Res.group("backups", "Manage alloco.db database backups", [
  Res.readCmd(
    "list",
    "List stored alloco.db backups, newest first",
    {},
    (api) => api.system.listSystemBackups(),
    systemBackups.list,
  ),
  Res.sendCmd(
    "create",
    "Create an immediate backup of alloco.db (excludes master.key)",
    {},
    (api) => api.system.createSystemBackup(),
    systemBackups.one,
  ),
  Res.deleteCmd(
    "delete",
    "Delete a stored alloco.db backup",
    { backup: Args.argument("backup", Ids.SystemBackupId, "System backup ID (sbk_...)") },
    (api, { backup }) => api.system.deleteSystemBackup({ params: { backupId: backup } }),
    ({ backup }) => [`deleted ${backup}`, { backupId: backup }],
  ),
  offsite,
]);

const recordLine = (r: System.SystemUpdateRecord) =>
  Arr.join(
    [
      r.kind === "restart"
        ? `${r.updateId}: restart ${r.stage.replace("_", " ")} at ${Render.when(r.updatedAt)}`
        : `${r.updateId}: ${r.stage.replace("_", " ")} to ${r.targetVersion} at ${Render.when(r.updatedAt)}`,
      ...(r.failure === null ? [] : [r.failure]),
    ],
    ", ",
  );

const showUpdate = Render.fieldsAnswer(System.SystemUpdateStatus, (status) => [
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
      : `${status.available.version} (${status.available.upToDate ? "up to date" : "newer"}), checked ${Render.when(status.available.checkedAt)}`,
  ],
]);

const showStarted = Render.fieldsAnswer(System.SystemUpdateStarted, (started) => [
  ["update", started.updateId],
  ["to", started.targetVersion],
  ["updater", started.containerId],
  [
    "next",
    "the node restarts within a minute, and rolls back on its own if the new release fails; follow it with alloco system update status",
  ],
]);

const update = Res.group(
  "update",
  "Check for and install alloco releases (node.settings to install)",
  [
    Res.readCmd(
      "status",
      "Show the running version, the last update or restart, and the latest release",
      {},
      (api) => api.system.getSystemUpdate(),
      showUpdate,
    ),
    Res.readCmd(
      "check",
      "Ask the release feed for the latest release",
      {},
      (api) => api.system.checkSystemUpdate(),
      showUpdate,
    ),
    Res.sendCmd(
      "start",
      "Update the node to the latest checked release: it restarts, and rolls back automatically if readiness fails",
      {
        image: Flag.String("image").pipe(
          Flag.withDescription(
            "Digest-pinned image reference confirmed from `alloco system update check`",
          ),
          Flag.optional,
        ),
      },
      (api, { image }) =>
        api.system.startSystemUpdate({ payload: Args.some("allocoImage", image) }),
      showStarted,
    ),
  ],
);

const showLogs = Render.answer(System.SystemLogsResponse, (page) => [
  ...Arr.flatMap(page.entries, (entry) => [
    `${Render.orDash(entry.timestamp)} ${Render.orDash(entry.level).padEnd(5)} ${entry.message}`,
    ...(entry.cause === null ? [] : [`  ${entry.cause.trimEnd()}`]),
  ]),
  `(${page.counts.error} error, ${page.counts.warn} warn, ${page.counts.info} info, ${page.counts.debug} debug lines match)`,
  ...(page.nextCursor === null ? [] : [`(older: --before '${page.nextCursor}')`]),
]);

export const system = Res.group(
  "system",
  "Inspect the node, its settings, logs, database backups, master key, updates and restarts",
  [
    Res.readCmd(
      "status",
      "Show node version, uptime, gateway, and last backup (node.read)",
      {},
      (api) => api.system.getSystem(),
      showStatus,
    ),
    Res.readCmd(
      "node",
      "Show the node's name, version and public addresses",
      {},
      (api) => api.catalog.getNode(),
      Render.fieldsAnswer(Catalog.NodeIdentitySnapshot, ({ node }) => [
        ["name", node.name],
        ["version", node.version],
        ...(node.availableVersion === null
          ? []
          : [["update available", node.availableVersion] as const]),
        ["addresses", Arr.join(node.addresses, ", ") || "-"],
      ]),
    ),
    settings,
    restart,
    Res.readCmd(
      "logs",
      "Read alloco's own log, newest first (node.read)",
      {
        limit: Args.intRange(
          "limit",
          { minimum: 1, maximum: System.MAX_SYSTEM_LOG_LIMIT },
          `Lines to return (default ${System.DEFAULT_SYSTEM_LOG_LIMIT}, up to ${System.MAX_SYSTEM_LOG_LIMIT})`,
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
        before: Args.optFlag("before", System.SystemLogCursor, "Pagination cursor"),
      },
      (api, { limit, levels, search, before }) =>
        api.system.readSystemLogs({
          query: {
            ...Args.pickSome({ limit, search, before }),
            ...(Arr.isReadonlyArrayNonEmpty(levels) ? { levels } : {}),
          },
        }),
      showLogs,
    ),
    starts,
    dockerHub,
    backups,
    masterKey,
    update,
  ],
);
