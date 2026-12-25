import { Access, Ids, Permissions } from "@alloco/contract";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { CreateRole } from "../account/shared/accessCommands.ts";
import { Gate } from "../account/shared/accessGates.ts";
import { catalogOfHome, homeScope, listedIn } from "../account/shared/accessRoles.ts";
import { AccessHome, AccountOrgNodeClient } from "../account/shared/accountOrgNodeApi.ts";
import { PermissionOutline } from "../account/shared/PermissionOutline.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { Dialog, DialogCancel } from "../ui/Dialog.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { TextField } from "../ui/TextField.ts";
import { UnsavedGuard } from "../ui/UnsavedGuard.ts";
import { BLANK_ROLE, isSeedChanged, MAX_ROLE_NAME, RoleSeed } from "./roleDraft.ts";

const NewRoleMessage = UiSchema.TaggedEnum({
  Opened: { seed: RoleSeed },
  UpdatedName: { name: Schema.String },
  ChangedPermissions: {
    held: Schema.Array(Access.Permission),
    along: Schema.Array(Access.Permission),
  },
  Submitted: {},
  SucceededCreate: { roleId: Ids.RoleId },
  FailedCreate: { problem: Problem },
  ClickedClose: {},
  ConfirmedDiscard: {},
  ClickedKeep: {},
});
const Message = NewRoleMessage;

const NewRoleEvents = UiSchema.TaggedEnum({ Closed: {} });

const NewRoleDialogNoDeps = Html.component({
  name: "NewRoleDialog",
  props: Schema.Struct({ home: AccessHome, seed: Schema.NullOr(RoleSeed), gate: Gate }),
  model: Schema.Struct({
    seed: RoleSeed,
    name: Schema.String,
    held: Schema.Array(Access.Permission),
    along: Schema.Array(Access.Permission),
    saving: Schema.Boolean,
    asking: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: Message,
  events: NewRoleEvents,
}).make({
  init: () => ({
    seed: BLANK_ROLE,
    name: "",
    held: [],
    along: [],
    saving: false,
    asking: false,
    problem: null,
  }),
  onPropsChange: ({ seed }, previous) =>
    seed !== null && !Equal.equals(seed, previous.seed) ? Message.Opened({ seed }) : undefined,
  update: {
    Opened: ($, { seed }) =>
      $.set({
        seed,
        name: seed.name,
        held: seed.permissions,
        along: [],
        saving: false,
        asking: false,
        problem: null,
      }),
    UpdatedName: ($, { name }) => $.evolve({ name: name.slice(0, MAX_ROLE_NAME), problem: null }),
    ChangedPermissions: ($, { held, along }) => $.evolve({ held, along, problem: null }),
    Submitted: ($) => {
      const { name, held, saving } = $.model;
      if (saving || Str.isEmpty(name.trim()) || !$.props.gate.allowed) return $.model;
      return $.evolve({ saving: true, problem: null }).run(
        CreateRole.make({
          home: $.props.home,
          name: name.trim(),
          permissions: Permissions.sorted(held),
        }).pipe(
          Command.match({
            onSuccess: ({ id }) => Message.SucceededCreate({ roleId: id }),
            onFailure: (error) => Message.FailedCreate({ problem: problemOf(error) }),
          }),
        ),
      );
    },
    SucceededCreate: ($) =>
      $.evolve({ saving: false })
        .send(ToastProvider, notice("success", "Role created"))
        .emit(NewRoleEvents.Closed()),
    FailedCreate: ($, { problem }) => $.evolve({ saving: false, problem }),
    ClickedClose: ($) => {
      const { seed, name, held } = $.model;
      return isSeedChanged(seed, name, held)
        ? $.evolve({ asking: true })
        : $.emit(NewRoleEvents.Closed());
    },
    ConfirmedDiscard: ($) => $.evolve({ asking: false }).emit(NewRoleEvents.Closed()),
    ClickedKeep: ($) => $.evolve({ asking: false }),
  },
  view: (h, { seed, name, held, along, saving, asking, problem }) => {
    const { home, gate } = h.props;
    const open = h.props.seed !== null;
    const form = h.id("form");
    const what = Str.isEmpty(name.trim()) ? "this new role" : name.trim();
    return h.div.class("contents").children(
      Dialog(h, {
        key: "new-role",
        open,
        side: "right",
        title: seed.from === null ? "New role" : `Duplicate ${seed.from}`,
        description: "Nothing is created until you press Create role. You can change it later.",
        dismissible: !saving,
        onClose: Message.ClickedClose(),
        body: (dialog) => [
          h.div.class("flex flex-col gap-3").children(
            h.form
              .id(form)
              .on("submit", Message.Submitted(), { preventDefault: true })
              .children(
                TextField(h, {
                  key: "name",
                  label: "Name",
                  value: name,
                  disabled: saving,
                  onUpdate: (next) => Message.UpdatedName({ name: next }),
                  decorate: (input) => dialog.initialFocus(input),
                }),
              ),
            PermissionOutline(h, {
              key: `outline:${seed.from ?? "blank"}`,
              props: {
                label: "Permissions for the new role",
                held,
                along,
                elsewhere: true,
                floor: "noted",
                listed: Permissions.PERMISSION_IDS.filter(listedIn(catalogOfHome(home))),
                scope: homeScope(home),
                editable: true,
                disabled: saving,
              },
              onEmit: {
                Changed: (next) => Message.ChangedPermissions(next),
              },
            }),
            problem === null ? null : ProblemBanner(h, { error: problem }),
          ),
        ],
        footer: (dialog) => [
          DialogCancel(h, dialog, { disabled: saving }),
          GatedButton(h, {
            key: "create",
            props: {
              label: "Create role",
              variant: "default",
              gate,
              loading: saving,
              disabled: Str.isEmpty(name.trim()),
            },
            onEmit: { Pressed: () => Message.Submitted() },
          }),
        ],
      }),
      ConfirmDialog(h, {
        key: "discard",
        props: {
          open: open && asking,
          title: "Discard unsaved changes?",
          description: `${what === "this new role" ? "This new role" : what} has not been created.`,
          confirmLabel: "Discard changes",
          cancelLabel: "Keep editing",
          pending: false,
          problem: null,
        },
        onEmit: {
          Confirmed: () => Message.ConfirmedDiscard(),
          Closed: () => Message.ClickedKeep(),
        },
      }),
      UnsavedGuard(h, {
        key: "guard",
        props: {
          unsaved: open && (saving || isSeedChanged(seed, name, held)) ? what : null,
          saving,
        },
      }),
    );
  },
});

export const NewRoleDialog = NewRoleDialogNoDeps.pipe(
  Component.provide(CreateRole.layerLasting.pipe(Layer.provide(AccountOrgNodeClient.layer))),
);
