import { type Catalog, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CommandPaletteDialog } from "../palette/CommandPaletteDialog.ts";
import type { CommandPaletteItem } from "../palette/CommandPaletteItem.ts";
import { ListProjectVariables, ListUnitVariables } from "../unit-sections/unitVariablesApi.ts";

const PickerMessage = UiSchema.TaggedEnum({
  Opened: {},
  Picked: { id: Schema.String },
  ClickedClose: {},
  ClickedRetry: {},
});

const PickerEvents = UiSchema.TaggedEnum({ Picked: { key: Schema.String }, Closed: {} });

const builtinItem = ({
  key,
  value,
  overridden,
  unavailable,
}: Catalog.BuiltinVariable): CommandPaletteItem => ({
  id: key,
  group: "Built-in variables",
  label: key,
  code: true,
  detail: overridden ? "Overridden by a variable" : (unavailable ?? value ?? "Unavailable"),
  disabled: value === null && !overridden,
});

const variableItem =
  (owner: "Server" | "Project") =>
  ({ key, kind }: Pick<Catalog.Variable, "key" | "kind">): CommandPaletteItem => ({
    id: key,
    group: "Server and project variables",
    label: key,
    code: true,
    detail: owner,
    ...(kind === "secret" ? { badge: "Secret" } : {}),
  });

export const VariablePicker = Html.component({
  name: "VariablePicker",
  props: Schema.Struct({
    open: Schema.Boolean,
    unitId: Ids.UnitId,
    projectId: Ids.ProjectId,
  }),
  model: Schema.Struct({
    /** Goes on reading what it shows while it closes. */
    asked: Schema.Boolean,
  }),
  message: PickerMessage,
  events: PickerEvents,
  queries: {
    own: {
      query: ListUnitVariables,
      args: ({ props: { unitId }, model }) => (model.asked ? { params: { unitId } } : undefined),
    },
    inherited: {
      query: ListProjectVariables,
      args: ({ props: { projectId }, model }) =>
        model.asked ? { params: { projectId } } : undefined,
    },
  },
}).make({
  init: ($) => ({ asked: $.props.open }),
  onPropsChange: ({ open }, previous) =>
    open && !previous.open ? PickerMessage.Opened() : undefined,
  update: {
    Opened: ($) => $.set({ asked: true }),
    Picked: ($, { id }) => $.emit(PickerEvents.Picked({ key: id })),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
    ClickedClose: ($) => $.emit(PickerEvents.Closed()),
  },
  view: (h) => {
    const own = retainedQueryValue(h.queries.own);
    const variables = own?.variables ?? [];
    const taken = new Set(variables.map(({ key }) => key));
    const inherited = (retainedQueryValue(h.queries.inherited)?.variables ?? []).filter(
      ({ key }) => !taken.has(key),
    );
    const names = new Set([...taken, ...inherited.map(({ key }) => key)]);
    const failed =
      h.queries.own._tag === "Failure"
        ? { ...h.queries.own, title: "Could not load variables" }
        : h.queries.inherited._tag === "Failure"
          ? { ...h.queries.inherited, title: "Could not load project variables" }
          : undefined;
    return h.div.class("contents").children(
      h.props.open
        ? CommandPaletteDialog(h, {
            key: "picker",
            props: {
              open: true,
              title: "Insert variable",
              description: "Insert a placeholder at the cursor. Alloco fills it before each start.",
              placeholder: "Search variables…",
              empty: "No matching variables.",
              loading: h.queries.own._tag === "Initial" || h.queries.inherited._tag === "Initial",
              ...(failed === undefined
                ? {}
                : {
                    failed: { title: failed.title, error: failed.cause, pending: failed.waiting },
                  }),
              items: [
                ...(own?.builtins ?? []).filter(({ key }) => !names.has(key)).map(builtinItem),
                ...variables.map(variableItem("Server")),
                ...inherited.map(variableItem("Project")),
              ],
            },
            onEmit: {
              Picked: ({ id }) => PickerMessage.Picked({ id }),
              RequestedClose: () => PickerMessage.ClickedClose(),
              Closed: () => undefined,
              Retried: () => PickerMessage.ClickedRetry(),
            },
          })
        : null,
    );
  },
});
