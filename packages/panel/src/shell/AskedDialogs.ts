import { Ids } from "@alloco/contract";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { AccountOrgNodeClient } from "../account/shared/accountOrgNodeApi.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { OpenPath } from "../navigation/Navigation.ts";
import { paths } from "../navigation/routes.ts";
import { MasterKeyDialog } from "../node/MasterKeyDialog.ts";
import { MasterKeyCommandsLive } from "../node/nodeCommands.ts";
import { NewOrganisationDialog } from "../org/NewOrganisationDialog.ts";
import { CreateOrganisation } from "../org/orgCommands.ts";
import { CreateProjectDialog } from "../projects/CreateProjectDialog.ts";
import { CustomizeProjectDialog } from "../projects/CustomizeProjectDialog.ts";
import { InstallHelp } from "./InstallHelp.ts";
import { ShellDialogs, ShellDialogsMessage } from "./ShellDialogs.ts";

const AskedDialogsMessage = UiSchema.TaggedEnum({
  Closed: {},
  Created: { orgId: Ids.OrgId },
});

const close = ShellDialogsMessage.Closed();

/** Shows the dialog that was asked for. */
const AskedDialogsNoDeps = Html.component({
  name: "AskedDialogs",
  model: Schema.Struct({}),
  message: AskedDialogsMessage,
  reads: { asked: ShellDialogs },
}).make({
  init: () => ({}),
  update: {
    Closed: ($) => $.send(ShellDialogs, close),
    Created: ($, { orgId }) =>
      $.send(ShellDialogs, close).run(
        OpenPath.make({ to: paths.home(orgId) }).pipe(Command.asNoop),
      ),
  },
  view: (h) => {
    const { asked } = h.reads;
    const closed = { Closed: () => AskedDialogsMessage.Closed() };
    return h.div.class("contents").children(
      asked?._tag === "NewProject"
        ? CreateProjectDialog(h, {
            key: "new-project",
            props: { open: true, orgId: asked.orgId, forServer: asked.forServer },
            onEmit: closed,
          })
        : null,
      asked?._tag === "CustomizeProject"
        ? CustomizeProjectDialog(h, {
            key: `customize:${asked.project.id}`,
            props: { open: true, project: asked.project },
            onEmit: closed,
          })
        : null,
      NewOrganisationDialog(h, {
        key: "new-organisation",
        props: { open: asked?._tag === "NewOrganisation" },
        onEmit: { ...closed, Created: ({ orgId }) => AskedDialogsMessage.Created({ orgId }) },
      }),
      MasterKeyDialog(h, {
        key: "master-key",
        props: { open: asked?._tag === "SaveMasterKey" },
        onEmit: closed,
      }),
      InstallHelp(h, {
        open: asked?._tag === "InstallHelp",
        onClose: AskedDialogsMessage.Closed(),
      }),
    );
  },
});

export const AskedDialogs = AskedDialogsNoDeps.pipe(
  Component.provide([
    Layer.mergeAll(
      CreateOrganisation.layerLasting,
      MasterKeyCommandsLive,
      CheckAccess.layerLive,
    ).pipe(Layer.provide(AccountOrgNodeClient.layer)),
    OpenPath.layer,
  ]),
);
