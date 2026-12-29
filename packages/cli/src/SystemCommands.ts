import { FileMode, Ids, OverviewQuery, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Argument, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import { EXIT, stop, usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Input from "./FileInput.ts";
import { ownPassword } from "./PasswordPrompt.ts";

export const overview = Calls.command(
  "overview",
  "List every organisation, project and server you can see, and what needs a look",
  {},
  Effect.fn("System.overview")(function* () {
    const seen = yield* Effect.flatMap(Client.connect, OverviewQuery.overview);
    yield* Calls.print(seen, [
      ...Arr.flatMap(seen.organisations, (org) => [
        `${org.id}  ${org.name}`,
        ...Arr.flatMap(org.projects, (project) => [
          `  ${project.id}  ${project.name}`,
          ...Arr.map(
            project.units,
            (unit) =>
              `    ${unit.id}  ${unit.name}  ${unit.observedState ?? "-"} (wants ${unit.wantedState})${unit.cause === null ? "" : `  ${unit.cause}`}`,
          ),
        ]),
      ]),
      ...Arr.map(
        seen.needsAttention,
        ({ id, kind, error }) => `needs attention: ${id}  ${kind}  ${error ?? ""}`,
      ),
      ...Arr.map(seen.running, ({ id, kind }) => `running: ${id}  ${kind}`),
      ...(seen.openAlerts === null || seen.openAlerts.count === 0
        ? []
        : [`open alerts: ${seen.openAlerts.count}, ${seen.openAlerts.critical} critical`]),
    ]);
  }),
);

/** Has the node update itself to the latest release, as the panel does. */
export const updateNode = Calls.reported(
  Effect.gen(function* () {
    const { system } = yield* Client.connect;
    const status = yield* system.checkSystemUpdate();
    const { available, version } = status;
    if (available?.upToDate === true) {
      return yield* Calls.print(status, [`The node runs ${version}, the latest version`]);
    }
    const started = yield* system.startSystemUpdate({
      payload: available === null ? {} : { allocoImage: available.allocoImage },
    });
    yield* Calls.print(started, [
      `The node updates from ${version} to ${started.targetVersion}, and goes back by itself if that fails.`,
      "See how it went: alloco system update status",
    ]);
  }),
);

export const projects = Calls.command(
  "list",
  "List the projects of an organisation, or of all you can see",
  { org: Flag.String("org").pipe(Flag.withSchema(Ids.OrgId), Flag.optional) },
  Effect.fn("System.projects")(function* ({ org }) {
    const api = yield* Client.connect;
    const listed = (orgId: Ids.OrgId) => api.catalog.listProjects({ params: { orgId } });
    const everywhere = Effect.fnUntraced(function* () {
      const { cursor, organisations } = yield* api.access.listOrganisations();
      const lists = yield* Effect.forEach(organisations, ({ id }) => listed(id), {
        concurrency: 4,
      });
      return { cursor, projects: Arr.flatMap(lists, ({ projects }) => projects) };
    });
    const answer = Option.isSome(org) ? yield* listed(org.value) : yield* everywhere();
    yield* Calls.print(answer, Render.human(answer, "project=id name org=organisationId subnet"));
  }),
);

export const operationWait = Calls.command(
  "wait",
  "Wait for an operation to end, and exit as it did",
  { operation: Argument.String("operation").pipe(Argument.withSchema(Ids.OperationId)) },
  Effect.fn("Operations.wait")(function* ({ operation: id }) {
    const ended = yield* Calls.followed({ id });
    yield* Calls.print(ended ?? { id });
  }),
);

export const acceptFiles = Calls.command(
  "accept-files",
  "Show what an interrupted write left in a volume, and accept it with --confirm-revision",
  {
    volume: Argument.String("volume").pipe(Argument.withSchema(Ids.VolumeId)),
    confirm: Flag.Int("confirm-revision").pipe(
      Flag.withDescription("Accept the files as shown at this revision"),
      Flag.optional,
    ),
  },
  Effect.fn("Volumes.acceptFiles")(function* ({ volume: volumeId, confirm }) {
    const api = yield* Client.connect;
    const params = { volumeId };
    if (Option.isSome(confirm)) {
      yield* api.storage.acceptVolumeFiles({ params, payload: { revision: confirm.value } });
      return yield* Calls.print({ ok: true, volumeId }, [`accepted the files of ${volumeId}`]);
    }
    const { volume } = yield* api.storage.previewVolumeFiles({ params });
    if (volume.incomplete === undefined) {
      return yield* usage("this volume has no interrupted write");
    }
    const confirmWith = Runtime.acceptFilesCommand(volume);
    yield* Calls.print({ incomplete: volume.incomplete, confirmWith }, [
      Runtime.interruptedFiles(volume),
      ...Render.human(volume.incomplete),
      `to accept the files as they are: ${confirmWith}`,
    ]);
  }),
);

const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });

export const exportKey = Calls.command(
  "export",
  "Export the master key, to keep outside the node. Asks for your password, never takes a token",
  {
    out: Flag.String("out").pipe(
      Flag.withMetavar("FILE"),
      Flag.withDescription("Write the key to a new file only you can read"),
      Flag.optional,
    ),
    show: Flag.Boolean("show").pipe(
      Flag.withDescription("Print the key, to paste into a password manager"),
      Flag.withDefault(false),
    ),
    password: Input.secretFlags("password", "your account password"),
  },
  Effect.fn("MasterKey.export")(function* ({ out, show, password: source }) {
    if (Option.isSome(out) === show) return yield* usage("pass one of --show or --out");
    const given = yield* Input.secret("password", source);
    const password = Option.isSome(given) ? given.value : yield* ownPassword;
    const api = yield* Client.connect;
    const { key, ...about } = yield* api.system.exportMasterKey({
      payload: { password: Redacted.value(password) },
    });
    if (Option.isNone(out)) yield* Calls.print({ key, ...about });
    else {
      const fs = yield* FileSystem.FileSystem;
      yield* fs
        .writeFileString(out.value, `${key}\n`, { flag: "wx", mode: PRIVATE_FILE })
        .pipe(
          Effect.catch((error) =>
            stop(EXIT.failed, `error: cannot write ${out.value}: ${error.message}`),
          ),
        );
      yield* Calls.print({ file: out.value, ...about });
    }
    yield* Render.err("Once it is in your password manager, run alloco system master-key verify.");
  }),
);

export const verifyKey = Calls.command(
  "verify",
  "Check a saved master key, or its fingerprint, and record that a copy exists",
  {
    key: Input.secretFlags("key", "the saved key"),
    fingerprint: Flag.optional(Flag.String("fingerprint")),
  },
  Effect.fn("MasterKey.verify")(function* ({ key: source, fingerprint }) {
    const payload = Option.isSome(fingerprint)
      ? { fingerprint: fingerprint.value.trim().toLowerCase() }
      : yield* Effect.map(Input.requiredSecret("key", source), (key) => ({
          key: Redacted.value(key),
        }));
    const api = yield* Client.connect;
    const { fingerprint: matched } = yield* api.system.confirmMasterKey({ payload });
    yield* Calls.print({ ok: true, fingerprint: matched }, [`the copy matches ${matched}`]);
  }),
);
