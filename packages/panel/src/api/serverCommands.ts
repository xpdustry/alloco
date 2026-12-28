import { Catalog, Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, UiHttpApi } from "effect/ui";

import { Problem, problemOf } from "../ui/problem.ts";
import { lasting, type Outcome } from "./Mutations.ts";
import { GetFleet, GetUnit, ListUnits } from "./queries.ts";
import { ServerApi, ServerClient } from "./ServerApi.ts";

const contract = { api: ServerApi, client: ServerClient } as const;

const UnitRef = { unitId: Ids.UnitId, projectId: Ids.ProjectId };

interface UnitRef {
  readonly unitId: Ids.UnitId;
  readonly projectId: Ids.ProjectId;
}

const entriesOf = ({ unitId, projectId }: UnitRef) => [
  GetFleet,
  GetUnit.entry({ params: { unitId } }),
  ListUnits.entry({ params: { projectId } }),
];

const unitRequest = ({ unitId }: UnitRef) => ({ params: { unitId } });

export class RenameUnit extends UiHttpApi.CommandService<RenameUnit>()("panel/RenameUnit", {
  ...contract,
  group: "catalog",
  endpoint: "updateUnit",
  args: { ...UnitRef, name: Schema.String, revision: Catalog.Unit.fields.revision },
  request: ({ unitId, name, revision }) => ({ params: { unitId }, payload: { name, revision } }),
  invalidates: () => [GetFleet],
  optimistic: ({ unitId, projectId, name }) => [
    GetUnit.patch({ params: { unitId } }, (snapshot) => ({
      ...snapshot,
      unit: { ...snapshot.unit, name },
    })),
    ListUnits.patch({ params: { projectId } }, (snapshot) => ({
      ...snapshot,
      units: snapshot.units.map((unit) => (unit.id === unitId ? { ...unit, name } : unit)),
    })),
  ],
}) {
  static readonly layerLasting = lasting(RenameUnit, ({ name }) => ({
    done: `Renamed to ${name}`,
    refused: `Could not rename to ${name}`,
    receipt: "rename",
  })).pipe(Layer.provide(RenameUnit.layer));
}

export class DeleteUnit extends UiHttpApi.CommandService<DeleteUnit>()("panel/DeleteUnit", {
  ...contract,
  group: "catalog",
  endpoint: "deleteUnit",
  args: { ...UnitRef, name: Schema.String },
  request: unitRequest,
  invalidates: entriesOf,
}) {
  static readonly layerLasting = lasting(DeleteUnit, ({ name }) => ({
    done: `${name} deleted`,
    refused: `Could not delete ${name}`,
    receipt: "delete",
  })).pipe(Layer.provide(DeleteUnit.layer));
}

export const Verb = Schema.Literals(["start", "stop", "restart", "skip-wait"]);
export type Verb = typeof Verb.Type;

const ACTIONS = {
  start: "startUnit",
  stop: "stopUnit",
  restart: "restartUnit",
  "skip-wait": "cancelUnitWait",
} as const satisfies Record<Verb, string>;

const OUTCOMES = {
  start: (name) => ({ done: `${name} is starting`, refused: `Could not start ${name}` }),
  stop: (name) => ({ done: `${name} stopped`, refused: `Could not stop ${name}` }),
  restart: (name) => ({ done: `${name} is restarting`, refused: `Could not restart ${name}` }),
  "skip-wait": (name) => ({ done: `${name} is starting`, refused: `Could not start ${name}` }),
} as const satisfies Record<Verb, (name: string) => Outcome>;

export class PowerUnit extends Command.Service<PowerUnit>()("panel/PowerUnit", {
  args: { ...UnitRef, name: Schema.String, verb: Verb },
  success: Schema.Void,
  error: Problem,
  invalidates: entriesOf,
}) {
  static readonly layer = PowerUnit.toLayer(
    Effect.map(
      ServerClient,
      ({ runtime }) =>
        ({ unitId, verb }) =>
          runtime[ACTIONS[verb]]({ params: { unitId } }).pipe(
            Effect.asVoid,
            Effect.mapError(problemOf),
          ),
    ),
  );
  static readonly layerLasting = lasting(PowerUnit, ({ name, verb }) => ({
    ...OUTCOMES[verb](name),
    receipt: "power",
  })).pipe(Layer.provide(PowerUnit.layer));
}

export class SendConsoleCommand extends UiHttpApi.CommandService<SendConsoleCommand>()(
  "panel/SendConsoleCommand",
  {
    ...contract,
    group: "console",
    endpoint: "sendConsoleCommand",
    mode: "queue",
  },
) {
  static readonly layerLasting = lasting(SendConsoleCommand, () => ({
    refused: "Could not send the command",
  })).pipe(Layer.provide(SendConsoleCommand.layer));
}
