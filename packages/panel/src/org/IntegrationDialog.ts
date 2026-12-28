import { DiscordIds, Gateway, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { Gate } from "../account/shared/accessGates.ts";
import { FormDialog } from "../account/shared/FormDialog.ts";
import { PasswordField } from "../account/shared/PasswordField.ts";
import { thenRefetched } from "../account/shared/settingsForm.ts";
import type { DialogParts } from "../ui/Dialog.ts";
import { formDraft, heldOf, openProblem } from "../ui/formDraft.ts";
import { FormField } from "../ui/FormField.ts";
import { LabelledCheckbox } from "../ui/FormRows.ts";
import { Icon } from "../ui/Icons.ts";
import { notice } from "../ui/notices.ts";
import { CodedProblem, codedProblemOf } from "../ui/problem.ts";
import { SelectField } from "../ui/SelectField.ts";
import { ValueList } from "../ui/ValueList.ts";
import { INTEGRATION_COPY, INTEGRATION_PROVIDERS } from "./integrationCopy.ts";
import {
  blankIntegration,
  firstIntegrationProblem,
  IntegrationDraft,
  integrationCreateOf,
  integrationDraftOf,
  integrationProblems,
  integrationUpdateOf,
  isIntegrationReady,
  isUnencrypted,
  lowerFirst,
  MAX_ACCESS_KEY_ID,
  MAX_ADDRESS,
  MAX_NAME,
  MAX_USERNAME,
} from "./integrationDraft.ts";
import { CreateIntegration, UpdateIntegration } from "./orgCommands.ts";

export const IntegrationRequest = UiSchema.TaggedEnum({
  Create: { kind: Gateway.IntegrationKind },
  Edit: { integration: Gateway.Integration },
});
type IntegrationRequest = typeof IntegrationRequest.Type;

const Props = Schema.Struct({
  orgId: Ids.OrgId,
  request: Schema.NullOr(IntegrationRequest),
  gate: Gate,
  discordGate: Gate,
});

const form = formDraft({
  nameOf: ({ name }: Gateway.Integration) => name,
  seed: integrationDraftOf,
  words: {
    kind: "the type",
    name: "the name",
    address: "the address",
    accessKeyId: "the access key ID",
    username: "the username",
    secret: "the secret",
    pingUsers: "the people to ping",
    pingRoles: "the roles to ping",
    startsAndStops: "starts and stops",
    deploys: "deploys",
  },
});

const Model = Schema.Struct({
  request: IntegrationRequest,
  created: IntegrationDraft,
  edit: Schema.NullOr(heldOf(Gateway.Integration, IntegrationDraft)),
  saving: Schema.Boolean,
  problem: Schema.NullOr(CodedProblem),
});
type Model = typeof Model.Type;

const IntegrationDialogMessage = UiSchema.TaggedEnum({
  Opened: { request: IntegrationRequest },
  Left: {},
  Changed: { draft: IntegrationDraft },
  PickedKind: { kind: Schema.String },
  Submitted: {},
  SucceededSave: { title: Schema.String },
  FailedSave: { problem: CodedProblem },
  ClickedClose: {},
});
const Message = IntegrationDialogMessage;

const IntegrationDialogEvents = UiSchema.TaggedEnum({ Closed: {} });

const opened = (request: IntegrationRequest): Model => ({
  request,
  created: blankIntegration(request._tag === "Create" ? request.kind : "cloudflare"),
  edit: null,
  saving: false,
  problem: null,
});

const subjectOf = (request: IntegrationRequest | null) =>
  request === null ? null : request._tag === "Create" ? request.kind : request.integration.id;

const stateOf = (props: typeof Props.Type, model: Model) => {
  const request = props.request ?? model.request;
  if (request._tag === "Create") {
    const draft = model.created;
    return {
      base: null,
      draft,
      edit: null,
      said: null,
      ready: isIntegrationReady(draft, "create"),
      blocked: null,
      gate: draft.kind === "discord" ? props.discordGate : props.gate,
    };
  }
  const edit =
    model.edit === null
      ? form.start(request.integration)
      : form.current(model.edit, request.integration, model.saving);
  const { base, draft } = edit;
  const update = integrationUpdateOf(base, draft);
  const changed = Object.keys(update).length > 1;
  const exposes =
    base.kind === "discord" && (update.credential !== undefined || update.discord !== undefined);
  return {
    base,
    draft,
    edit,
    said: edit.notice,
    ready: isIntegrationReady(draft, "edit") && changed,
    blocked: changed ? null : "Nothing changed yet.",
    gate: exposes ? props.discordGate : props.gate,
  };
};

const IntegrationFields = <M>(
  h: Html.H<M>,
  options: {
    readonly draft: IntegrationDraft;
    readonly mode: "create" | "edit";
    readonly disabled: boolean;
    readonly focused: DialogParts["initialFocus"];
    readonly onChange: (draft: IntegrationDraft) => M;
  },
) => {
  const { draft, mode, disabled, onChange } = options;
  const copy = INTEGRATION_COPY[draft.kind];
  const problems = integrationProblems(draft, copy.secret.label);
  const secret = lowerFirst(copy.secret.label);
  return h.div
    .key(draft.kind)
    .class("contents")
    .children(
      FormField(h, {
        key: "name",
        label: "Name",
        value: draft.name,
        placeholder: INTEGRATION_PROVIDERS.find(({ kind }) => kind === draft.kind)?.placeholder,
        maxLength: MAX_NAME,
        disabled,
        onUpdate: (name) => onChange({ ...draft, name }),
        decorate: (input) => options.focused(input),
      }),
      draft.kind === "discord"
        ? null
        : FormField(h, {
            key: "address",
            label: copy.address.label,
            value: draft.address,
            hint: isUnencrypted(draft) ? undefined : copy.address.hint,
            placeholder: copy.address.placeholder,
            maxLength: MAX_ADDRESS,
            mono: true,
            disabled,
            onUpdate: (address) => onChange({ ...draft, address }),
            below: [
              isUnencrypted(draft)
                ? h.p
                    .class("flex items-center gap-1.5 text-xs text-warning-foreground")
                    .attr("role", "status")
                    .children(
                      Icon(h, "alert", "size-3.5 shrink-0"),
                      "Backups will be transferred unencrypted over HTTP to this endpoint.",
                    )
                : null,
            ],
          }),
      draft.kind === "s3"
        ? FormField(h, {
            key: "access-key",
            label: "Access key ID",
            value: draft.accessKeyId,
            hint: "Displayed on the integration to help identify the key.",
            maxLength: MAX_ACCESS_KEY_ID,
            mono: true,
            disabled,
            onUpdate: (accessKeyId) => onChange({ ...draft, accessKeyId }),
          })
        : null,
      draft.kind === "registry"
        ? FormField(h, {
            key: "username",
            label: "Username",
            value: draft.username,
            hint: "The account this token belongs to.",
            error: problems.username,
            maxLength: MAX_USERNAME,
            mono: true,
            disabled,
            onUpdate: (username) => onChange({ ...draft, username }),
          })
        : null,
      PasswordField(h, {
        key: "secret",
        props: {
          label: mode === "create" ? copy.secret.label : `New ${secret}`,
          value: draft.secret,
          autocomplete: "off",
          subject: secret,
          hint: mode === "create" ? copy.secret.create : copy.secret.keep,
          error: problems.secret,
          disabled,
        },
        onEmit: { Updated: ({ value }) => onChange({ ...draft, secret: value }) },
      }),
      draft.kind === "discord"
        ? h.div.class("contents").children(
            ValueList(h, {
              key: "ping-users",
              props: {
                label: "Ping people (optional)",
                noun: "user ID",
                values: draft.pingUsers,
                problems: problems.pingUsers,
                max: DiscordIds.MAX,
                placeholder: "1188000000000000010",
                hint: "A new problem pings them. In Discord, turn on Developer Mode, then right-click someone › Copy User ID.",
                disabled,
              },
              onEmit: { Changed: ({ values }) => onChange({ ...draft, pingUsers: values }) },
            }),
            ValueList(h, {
              key: "ping-roles",
              props: {
                label: "Ping roles (optional)",
                noun: "role ID",
                values: draft.pingRoles,
                problems: problems.pingRoles,
                max: DiscordIds.MAX,
                placeholder: "1188000000000000010",
                hint: "In the server's settings › Roles, right-click a role › Copy Role ID.",
                disabled,
              },
              onEmit: { Changed: ({ values }) => onChange({ ...draft, pingRoles: values }) },
            }),
            h.fieldset.class("flex flex-col gap-1").children(
              h.legend
                .class("mb-1.5 text-xs text-pretty text-muted-foreground")
                .children(
                  "Sends problems as they open and end. Everyone in the channel sees the names of the organisation's servers and projects. Also send:",
                ),
              LabelledCheckbox(h, {
                key: "starts",
                label: "Starts and stops",
                checked: draft.startsAndStops,
                disabled,
                onToggle: (startsAndStops) => onChange({ ...draft, startsAndStops }),
              }),
              LabelledCheckbox(h, {
                key: "deploys",
                label: "Deploys",
                checked: draft.deploys,
                disabled,
                onToggle: (deploys) => onChange({ ...draft, deploys }),
              }),
            ),
          )
        : null,
    );
};

export const IntegrationDialog = Html.component({
  name: "IntegrationDialog",
  props: Props,
  model: Model,
  message: Message,
  events: IntegrationDialogEvents,
}).make({
  init: () => opened(IntegrationRequest.Create({ kind: "cloudflare" })),
  onPropsChange: ({ request }, previous) => {
    if (subjectOf(request) === subjectOf(previous.request)) return undefined;
    return request === null ? Message.Left() : Message.Opened({ request });
  },
  update: {
    Opened: ($, { request }) => $.set(opened(request)),
    // What was typed holds a secret.
    Left: ($) => $.set({ ...opened($.model.request), saving: $.model.saving }),
    Changed: ($, { draft }) => {
      const { edit } = stateOf($.props, $.model);
      return edit === null
        ? $.evolve({ created: draft, problem: null })
        : $.evolve({ edit: { ...edit, draft }, problem: null });
    },
    PickedKind: ($, { kind }) => {
      const picked = INTEGRATION_PROVIDERS.find((each) => each.kind === kind)?.kind;
      return picked === undefined || picked === $.model.created.kind
        ? $.model
        : $.evolve({ created: blankIntegration(picked), problem: null });
    },
    Submitted: ($) => {
      const { orgId } = $.props;
      const { base, draft, edit, ready, gate } = stateOf($.props, $.model);
      if ($.model.saving || !ready || !gate.allowed) return $.model;
      const settled = (title: string) => ({
        onSuccess: () => Message.SucceededSave({ title }),
        onFailure: (error: unknown) => Message.FailedSave({ problem: codedProblemOf(error) }),
      });
      const sending = $.evolve({
        edit: edit === null ? null : { ...edit, notice: null },
        saving: true,
        problem: null,
      });
      return base === null
        ? sending.run(
            CreateIntegration.make({
              params: { orgId },
              payload: integrationCreateOf(draft),
            }).pipe(thenRefetched, Command.match(settled("Integration added"))),
          )
        : sending.run(
            UpdateIntegration.make({
              params: { orgId, integrationId: base.id },
              payload: integrationUpdateOf(base, draft),
            }).pipe(thenRefetched, Command.match(settled("Integration saved"))),
          );
    },
    SucceededSave: ($, { title }) =>
      $.evolve({ saving: false, edit: null, created: blankIntegration($.model.created.kind) })
        .send(ToastProvider, notice("success", title))
        .emit(IntegrationDialogEvents.Closed()),
    FailedSave: ($, { problem }) => $.evolve({ saving: false, problem }),
    ClickedClose: ($) => $.emit(IntegrationDialogEvents.Closed()),
  },
  view: (h, model) => {
    const { saving, problem } = model;
    const { base, draft, said, ready, blocked, gate } = stateOf(h.props, model);
    const copy = INTEGRATION_COPY[draft.kind];
    return FormDialog(h, {
      key: "integration",
      open: h.props.request !== null,
      title: base === null ? "Add integration" : `Edit ${base.name}`,
      description: copy.description,
      submitLabel: base === null ? "Add integration" : "Save",
      saving,
      ready,
      gate,
      blocked: firstIntegrationProblem(draft, copy.secret.label) ?? blocked,
      problem: openProblem(problem, said !== null),
      notice: said,
      on: {
        submit: Message.Submitted(),
        close: Message.ClickedClose(),
      },
      body: (dialog) => [
        base === null
          ? SelectField(h, {
              key: "kind",
              props: {
                label: "Type",
                labelLook: "quiet",
                value: draft.kind,
                options: INTEGRATION_PROVIDERS.map(({ kind, name }) => ({
                  value: kind,
                  label: name,
                })),
                disabled: saving,
              },
              onEmit: { Picked: ({ value }) => Message.PickedKind({ kind: value }) },
            })
          : null,
        IntegrationFields(h, {
          draft,
          mode: base === null ? "create" : "edit",
          disabled: saving,
          focused: dialog.initialFocus,
          onChange: (next) => Message.Changed({ draft: next }),
        }),
      ],
    });
  },
});
