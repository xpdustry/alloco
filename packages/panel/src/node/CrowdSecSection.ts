import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { GetNodeSettings } from "../access/accountOrgNodeApi.ts";
import { gateOf } from "../api/accessGates.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { ValueRow } from "../ui/FormRows.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { makeConfirmAction } from "../ui/makeConfirmAction.ts";
import { ReadState } from "../ui/ReadState.ts";
import { TitledGroup } from "../ui/TitledGroup.ts";
import { Awaited } from "../ui/Together.ts";
import { CrowdSecDialog } from "./CrowdSecDialog.ts";
import { UpdateNodeSettings } from "./nodeCommands.ts";

const CHECK = { action: "node.settings.update", targets: {} } as const;

const { definition: TurnOffCrowdSecDialog } = makeConfirmAction({
  name: "TurnOffCrowdSecDialog",
  target: Schema.Int,
  describe: () => ({
    title: "Turn off CrowdSec?",
    description:
      "Visitors it bans can reach your domains again. Alloco deletes the stored key about a day later.",
    confirmLabel: "Turn off",
  }),
  run: (revision) => UpdateNodeSettings.make({ payload: { revision, crowdsec: null } }),
  done: "CrowdSec turned off",
});

const CrowdSecMessage = UiSchema.TaggedEnum({
  ClickedEdit: {},
  ClickedTurnOff: { revision: Schema.Int },
  ClosedDialog: {},
});
const Message = CrowdSecMessage;

export const CrowdSecSection = Html.component({
  name: "CrowdSecSection",
  model: Schema.Struct({ editing: Schema.Boolean, turningOff: Schema.NullOr(Schema.Int) }),
  message: Message,
  queries: {
    gates: { query: CheckAccess, args: () => ({ checks: [CHECK] }) },
    settings: {
      query: GetNodeSettings,
      args: ({ queries }) => (gateOf(queries.gates, CHECK).allowed ? {} : undefined),
    },
  },
}).make({
  init: () => ({ editing: false, turningOff: null }),
  update: {
    ClickedEdit: ($) => $.evolve({ editing: true }),
    ClickedTurnOff: ($, { revision }) => $.evolve({ turningOff: revision }),
    ClosedDialog: ($) => $.evolve({ editing: false, turningOff: null }),
  },
  view: (h, { editing, turningOff }) => {
    const gate = gateOf(h.queries.gates, CHECK);
    if (!gate.allowed)
      return h.div.class("contents").children(Awaited(h, gate.state === "checking"));
    const settings = retainedQueryValue(h.queries.settings);
    const set = settings !== null && settings.crowdsec !== null;
    return h.div.class("contents").children(
      TitledGroup(h, {
        id: "crowdsec",
        icon: "shield",
        title: "CrowdSec",
        description: "The gateway refuses visitors that CrowdSec bans.",
        actions:
          settings === null
            ? []
            : [
                set
                  ? GatedButton(h, {
                      key: "off",
                      props: { label: "Turn off", variant: "ghost", gate },
                      onEmit: {
                        Pressed: () => Message.ClickedTurnOff({ revision: settings.revision }),
                      },
                    })
                  : null,
                GatedButton(h, {
                  key: "edit",
                  props: { label: set ? "Edit" : "Connect", icon: set ? "edit" : "plus", gate },
                  onEmit: { Pressed: () => Message.ClickedEdit() },
                }),
              ],
        children: ReadState(h, {
          result: h.queries.settings,
          what: "the CrowdSec connection",
          className: "p-4",
          children: ({ crowdsec }) => [
            ValueRow(h, {
              key: "address",
              label: "Address",
              children: [
                crowdsec === null
                  ? h.span.class("text-sm text-muted-foreground").children("Off")
                  : h.span.class("min-w-0 font-mono text-xs wrap-anywhere").children(crowdsec.url),
              ],
            }),
            ...(crowdsec === null
              ? []
              : [
                  ValueRow(h, {
                    key: "appsec",
                    label: "AppSec",
                    children: [
                      crowdsec.appsecUrl === null
                        ? h.span.class("text-sm text-muted-foreground").children("Off")
                        : h.span
                            .class("min-w-0 font-mono text-xs wrap-anywhere")
                            .children(crowdsec.appsecUrl),
                    ],
                  }),
                  ValueRow(h, {
                    key: "panel",
                    label: "Bans on the panel",
                    children: [
                      h.span
                        .class("text-sm text-muted-foreground")
                        .children(crowdsec.guardPanel ? "On" : "Off"),
                    ],
                  }),
                ]),
          ],
        }),
        dialogs: [
          settings === null
            ? null
            : CrowdSecDialog(h, {
                key: "edit-dialog",
                props: { open: editing, subject: settings, gate },
                onEmit: { Closed: () => Message.ClosedDialog() },
              }),
          TurnOffCrowdSecDialog(h, {
            key: "off-dialog",
            props: { target: turningOff },
            onEmit: { Closed: () => Message.ClosedDialog() },
          }),
        ],
      }),
    );
  },
});
