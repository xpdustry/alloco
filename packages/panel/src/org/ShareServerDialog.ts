import { Access, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { ALLOWED, bothOf, gateOf } from "../account/shared/accessGates.ts";
import { FormDialog } from "../account/shared/FormDialog.ts";
import { ListProjects, ListUnits } from "../api/queries.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetMe } from "../api/session.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { FormField } from "../ui/FormField.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { SelectField } from "../ui/SelectField.ts";
import { CreateShare } from "./orgCommands.ts";
import { scopeChoicesOf, unitArgsIn } from "./scopeChoices.ts";
import { BY_ID, receiverOf, SharedScope, sharesOf, typedOrgProblem } from "./shareChoices.ts";

const Props = Schema.Struct({
  orgId: Ids.OrgId,
  open: Schema.Boolean,
  scope: Schema.NullOr(SharedScope),
  outgoing: Schema.Array(Access.Share),
});

const Model = Schema.Struct({
  /** Goes on reading what it shows while it closes. */
  asked: Schema.Boolean,
  server: Schema.NullOr(SharedScope),
  picked: Schema.NullOr(Schema.String),
  typed: Schema.String,
  saving: Schema.Boolean,
  problem: Schema.NullOr(Problem),
});
type Model = typeof Model.Type;

const ShareServerDialogMessage = UiSchema.TaggedEnum({
  Opened: {},
  PickedServer: { scope: Schema.String },
  PickedReceiver: { value: Schema.String },
  TypedReceiver: { value: Schema.String },
  Submitted: {},
  SucceededShare: {},
  FailedShare: { problem: Problem },
  ClickedClose: {},
});
const Message = ShareServerDialogMessage;
const Events = UiSchema.TaggedEnum({ Closed: {} });

const EMPTY: Model = {
  asked: false,
  server: null,
  picked: null,
  typed: "",
  saving: false,
  problem: null,
};

const isUnitScope = Schema.is(SharedScope);

const draftOf = (
  props: typeof Props.Type,
  model: Model,
  organisations: ReadonlyArray<Access.Organisation>,
) => {
  const scope = props.scope ?? model.server;
  const taken = new Set(
    sharesOf(props.outgoing, scope).map((share) => share.receivingOrganisationId),
  );
  const choices = organisations.filter(({ id }) => id !== props.orgId && !taken.has(id));
  return {
    scope,
    choices,
    ...receiverOf({ choices, picked: model.picked, typed: model.typed, taken }),
  };
};

const checksOf = (scope: Access.Scope | null, receiver: Ids.OrgId | null) => {
  const targets = [scope, receiver === null ? null : Access.orgScope(receiver)];
  return targets
    .filter((each) => each !== null)
    .map((each): Access.Check => ({ action: "share.create", targets: { scope: each } }));
};

export const ShareServerDialog = Html.component({
  name: "ShareServerDialog",
  props: Props,
  model: Model,
  message: Message,
  events: Events,
  queries: {
    organisations: {
      query: GetMe,
      args: ({ model }) => (model.asked ? {} : undefined),
    },
    projects: {
      query: ListProjects,
      args: ({ props: { orgId, scope }, model }) =>
        model.asked && scope === null ? { params: { orgId } } : undefined,
    },
    units: { queryMany: ListUnits, args: ({ queries }) => unitArgsIn(queries.projects) },
    gates: {
      query: CheckAccess,
      args: ({ props, model, queries }) => {
        const { scope, receiver } = draftOf(
          props,
          model,
          retainedQueryValue(queries.organisations)?.organisations ?? [],
        );
        const checks = checksOf(scope, receiver);
        return checks.length === 0 ? undefined : { checks };
      },
    },
  },
}).make({
  init: ($) => ({ ...EMPTY, asked: $.props.open }),
  onPropsChange: ({ open }, previous) => (open && !previous.open ? Message.Opened() : undefined),
  update: {
    Opened: ($) => $.set({ ...EMPTY, asked: true }),
    PickedServer: ($, { scope }) =>
      isUnitScope(scope) ? $.evolve({ server: scope, problem: null }) : $.model,
    PickedReceiver: ($, { value }) => $.evolve({ picked: value, problem: null }),
    TypedReceiver: ($, { value }) => $.evolve({ typed: value, problem: null }),
    Submitted: ($) => {
      const { scope, receiver, taken } = draftOf(
        $.props,
        $.model,
        retainedQueryValue($.queries.organisations)?.organisations ?? [],
      );
      if ($.model.saving || scope === null || receiver === null || taken) return $.model;
      const open = checksOf(scope, receiver).every(
        (check) => gateOf($.queries.gates, check).allowed,
      );
      return open
        ? $.evolve({ saving: true, problem: null }).run(
            CreateShare.make({ payload: { scope, receivingOrgId: receiver } }).pipe(
              Command.match({
                onSuccess: () => Message.SucceededShare(),
                onFailure: (error) => Message.FailedShare({ problem: problemOf(error) }),
              }),
            ),
          )
        : $.model;
    },
    SucceededShare: ($) =>
      $.set(EMPTY).send(ToastProvider, notice("success", "Server shared")).emit(Events.Closed()),
    FailedShare: ($, { problem }) => $.evolve({ saving: false, problem }),
    ClickedClose: ($) => $.set(EMPTY).emit(Events.Closed()),
  },
  view: (h, model) => {
    const { open, scope: fixed } = h.props;
    const { picked, typed, saving, problem } = model;
    const { projects, units, organisations, gates } = h.queries;
    const { scope, choices, byId, receiver, taken } = draftOf(
      h.props,
      model,
      retainedQueryValue(organisations)?.organisations ?? [],
    );
    const places = scopeChoicesOf(projects, units);
    const servers = places.choices.filter(({ kind }) => kind === "unit");
    const ready = scope !== null && receiver !== null && !taken;
    const gate = checksOf(scope, receiver)
      .map((check) => gateOf(gates, check))
      .reduce(bothOf, ALLOWED);
    return FormDialog(h, {
      key: "share",
      open,
      title: fixed === null ? "Share a server with an organisation" : "Share this server",
      description:
        "Lets another organisation’s servers start after this one. No access to its console, files, settings, network or status.",
      submitLabel: "Share",
      saving,
      ready,
      gate,
      blocked: ready
        ? null
        : fixed === null
          ? "Select a server and receiving organisation."
          : "Select a receiving organisation.",
      problem,
      on: {
        submit: Message.Submitted(),
        close: Message.ClickedClose(),
      },
      body: () => [
        places.problem === null
          ? null
          : ProblemBanner(h, { title: "Could not load every server", error: places.problem }),
        fixed === null
          ? SelectField(h, {
              key: "server",
              props: {
                label: "Server",
                labelLook: "quiet",
                placeholder: "Select a server",
                value: scope,
                options: servers.map(({ scope: value, name, group }) => ({
                  value,
                  label: name,
                  group,
                })),
                disabled: saving,
              },
              onEmit: { Picked: ({ value }) => Message.PickedServer({ scope: value }) },
            })
          : null,
        choices.length === 0
          ? null
          : h.div.class("flex flex-col gap-2").children(
              SelectField(h, {
                key: "receiver",
                props: {
                  label: "Share with",
                  labelLook: "quiet",
                  placeholder: "Select an organisation",
                  value: picked,
                  options: [
                    ...choices.map(({ id, name }) => ({ value: id, label: name })),
                    { value: BY_ID, label: "Another organisation (by ID)" },
                  ],
                  disabled: saving,
                },
                onEmit: { Picked: ({ value }) => Message.PickedReceiver({ value }) },
              }),
              h.p
                .class("text-xs text-pretty text-muted-foreground")
                .children(
                  "Requires “Share a server with another organisation” in the receiving organisation.",
                ),
            ),
        byId
          ? FormField(h, {
              key: "receiver-id",
              label: "Organisation ID",
              value: typed,
              hint: "Ask someone who can share servers in that organisation for its ID.",
              error: typedOrgProblem(typed, taken),
              placeholder: "org_…",
              mono: true,
              disabled: saving,
              onUpdate: (value) => Message.TypedReceiver({ value }),
            })
          : null,
      ],
    });
  },
});
