import { Catalog, Console, Runtime } from "@alloco/contract";
import { Bytes } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import { Argument, Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Args from "./Args.ts";
import * as Calls from "./Calls.ts";
import * as Client from "./Client.ts";
import * as Input from "./Input.ts";
import { showAccepted } from "./Operations.ts";
import * as Render from "./Render.ts";
import { logsCommand, metricsCommand, runCommand } from "./Runs.ts";

const stateOf = (unit: Catalog.Unit) =>
  `${Render.orDash(unit.observedState)} (wants ${unit.wantedState})`;

const showUnits = Render.answer(Catalog.UnitList, (list) =>
  Render.table(
    ["UNIT", "NAME", "KIND", "STATE", "LIMITS"],
    Arr.map(list.units, (unit) => [
      unit.id,
      unit.name,
      unit.kind,
      stateOf(unit),
      `${unit.limits.cpuMillis} mCPU, ${Bytes.format(unit.limits.memoryMiB * Bytes.MiB)}`,
    ]),
  ),
);

const unitLines = (unit: Catalog.Unit) =>
  Render.fields([
    ["id", unit.id],
    ["name", unit.name],
    ["kind", unit.kind],
    ["project", unit.projectId],
    ["state", stateOf(unit)],
    ["cause", Render.orDash(unit.runtime.cause)],
    ["address", unit.bridgeIp],
    [
      "limits",
      `${unit.limits.cpuMillis} mCPU, ${Bytes.format(unit.limits.memoryMiB * Bytes.MiB)} memory, ${unit.limits.pidsLimit} processes`,
    ],
    ["image", Render.orDash(unit.config?.process?.image)],
    [
      "mounts",
      Arr.join(
        Arr.map(
          unit.config?.mounts ?? [],
          (mount) => `${mount.volumeName}:${mount.target}${mount.readOnly ? " (ro)" : ""}`,
        ),
        ", ",
      ) || "-",
    ],
    ["revision", String(unit.revision)],
  ]);

const showUnit = Render.answer(Catalog.UnitSnapshot, (snapshot) => unitLines(snapshot.unit));
const showUnitChanged = Render.answer(Catalog.UnitChange, (change) => [
  ...unitLines(change.unit),
  ...(change.operationId === null ? [] : [`operation: ${change.operationId}`]),
]);

const unitCreate = Command.make(
  "create",
  {
    project: Args.projectFlag,
    file: Input.fileArgument(
      "unit.json",
      "Path to the server as JSON: name, kind, process or recipeRevisionId, mounts, ports, variables, start",
    ),
    approval: Calls.approval,
  },
  ({ project, file, approval }) =>
    Effect.flatMap(Input.json(Catalog.UnitCreate, file), (payload) =>
      Calls.send(approval, (api, headers) =>
        api.catalog.createUnit({ params: { projectId: project }, headers, payload }),
      ),
    ).pipe(Effect.flatMap(showUnitChanged)),
).pipe(
  Command.withDescription(
    "Create a server, all of it at once; its operation pins, prepares, installs and starts",
  ),
);

const unitEdit = Command.make(
  "edit",
  {
    unit: Args.unit,
    file: Input.fileArgument(
      "edit.json",
      "Path to the fields to change as JSON, with the revision you edited",
    ),
    approval: Calls.approval,
  },
  ({ unit, file, approval }) =>
    Effect.flatMap(Input.json(Catalog.UnitUpdate, file), (payload) =>
      Calls.send(approval, (api, headers) =>
        api.catalog.updateUnit({ params: { unitId: unit }, headers, payload }),
      ),
    ).pipe(Effect.flatMap(showUnitChanged)),
).pipe(
  Command.withDescription(
    "Change a server's name, limits, process, recipe revision, start order or mounts; restart to apply what needs a new container",
  ),
);

const unitDelete = Command.make(
  "delete",
  { unit: Args.unit, approval: Calls.approval },
  ({ unit, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.catalog.deleteUnit({ params: { unitId: unit }, headers }),
    ).pipe(Effect.flatMap(showAccepted)),
).pipe(Command.withDescription("Stop and delete a server; its volumes stay"));

const recipeEndpointOf = (api: Client.V1, phase: "install" | "update" | "reinstall") =>
  ({
    install: api.runtime.runInstall,
    update: api.runtime.runUpdate,
    reinstall: api.runtime.runReinstall,
  })[phase];

const recipeRun = (phase: "install" | "update" | "reinstall", description: string) =>
  Command.make(phase, { unit: Args.unit, approval: Calls.approval }, ({ unit, approval }) =>
    Calls.send(approval, (api, headers) =>
      recipeEndpointOf(api, phase)({ params: { unitId: unit }, headers }),
    ).pipe(Effect.flatMap(showAccepted)),
  ).pipe(Command.withDescription(description));

const unitList = Command.make("list", { project: Args.projectFlag }, ({ project }) =>
  Calls.read((api) => api.catalog.listUnits({ params: { projectId: project } }), showUnits),
).pipe(Command.withDescription("List units in a project"));

const unitGet = Command.make("get", { unit: Args.unit }, ({ unit }) =>
  Calls.read((api) => api.catalog.getUnit({ params: { unitId: unit } }), showUnit),
).pipe(Command.withDescription("Show unit state, limits, process, and mounts"));

const unitRename = Command.make(
  "rename",
  { unit: Args.unit, name: Args.newName, revision: Args.revision, approval: Calls.approval },
  ({ unit, name, revision, approval }) =>
    Calls.revise(
      approval,
      revision,
      (api) =>
        Effect.map(api.catalog.getUnit({ params: { unitId: unit } }), (read) => read.unit.revision),
      (api, headers, based) =>
        api.catalog.updateUnit({
          params: { unitId: unit },
          headers,
          payload: { name, revision: based },
        }),
    ).pipe(Effect.flatMap(showUnitChanged)),
).pipe(Command.withDescription("Rename a unit"));

const showPower = Render.answer(Runtime.PowerActionResult, (result) => [
  `${result.action}: ${result.unitId} is ${Render.orDash(result.state)}`,
]);

const endpointOf = (api: Client.V1, action: Runtime.PowerAction) =>
  ({
    start: api.runtime.startUnit,
    stop: api.runtime.stopUnit,
    restart: api.runtime.restartUnit,
    cancel_wait: api.runtime.cancelUnitWait,
  })[action];

const power = (name: string, description: string, action: Runtime.PowerAction) =>
  Command.make(name, { unit: Args.unit, approval: Calls.approval }, ({ unit, approval }) =>
    Calls.send(approval, (api, headers) =>
      endpointOf(api, action)({ params: { unitId: unit }, headers }),
    ).pipe(Effect.flatMap(showPower)),
  ).pipe(Command.withDescription(description));

const showSent = Render.answer(Console.ConsoleCommandSent, (sent) => [
  `sent (seq ${sent.seq}); pass --after ${sent.seq} to console output to read replies`,
]);

const consoleSend = Command.make(
  "send",
  {
    unit: Args.unit,
    command: Argument.String("command").pipe(
      Argument.withDescription("Command line to send to stdin"),
      Argument.atLeast(1),
    ),
    approval: Calls.approval,
  },
  ({ unit, command, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.console.sendConsoleCommand({
        params: { unitId: unit },
        headers,
        payload: { command: Arr.join(command, " ") },
      }),
    ).pipe(Effect.flatMap(showSent)),
).pipe(Command.withDescription("Send a command to a running unit's console"));

const showOutput = Render.answer(Console.ConsoleOutput, (output) => [
  ...(output.truncated ? ["(older lines after cursor were pruned)"] : []),
  ...Arr.map(
    output.lines,
    (line) => `${line.seq} ${line.stream === "stdin" ? "> " : ""}${line.text}`,
  ),
  `(latest line ${output.latestSeq})`,
]);

const Seq = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const consoleOutput = Command.make(
  "output",
  {
    unit: Args.unit,
    after: Flag.Int("after").pipe(
      Flag.withDescription("Return lines after this sequence number"),
      Flag.mapEffect(Args.parse(Seq)),
      Flag.optional,
    ),
    limit: Args.outputLimit("Maximum lines to return"),
  },
  ({ unit, after, limit }) =>
    Calls.read(
      (api) =>
        api.console.readConsoleOutput({
          params: { unitId: unit },
          query: {
            ...Args.some("after", after),
            ...Args.some("limit", limit),
          },
        }),
      showOutput,
    ),
).pipe(Command.withDescription("Read console output lines from a unit"));

const consoleCommand = Command.make("console").pipe(
  Command.withDescription("Interact with a unit's console"),
  Command.withSubcommands([consoleSend, consoleOutput]),
);

export const unit = Command.make("unit").pipe(
  Command.withDescription("Manage units, power state, consoles, logs, runs, and metrics"),
  Command.withSubcommands([
    unitList,
    unitGet,
    unitCreate,
    unitEdit,
    unitRename,
    unitDelete,
    recipeRun("install", "Run a game's recipe install onto its volumes"),
    recipeRun("update", "Back up a game's volumes, then run its recipe update"),
    recipeRun("reinstall", "Back up a game's volumes, wipe its recipe's wipe set, then reinstall"),
    power("start", "Start a unit asynchronously", "start"),
    power("stop", "Stop a unit", "stop"),
    power("restart", "Restart a unit", "restart"),
    power("cancel-wait", "Cancel a unit's wait on startup dependencies", "cancel_wait"),
    consoleCommand,
    logsCommand,
    runCommand,
    metricsCommand,
  ]),
);
