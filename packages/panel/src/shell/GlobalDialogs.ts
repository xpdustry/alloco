import { Catalog, Ids } from "@alloco/contract";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";

import { AccountOrgNodeClient } from "../access/accountOrgNodeApi.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { OpenPath } from "../navigation/Navigation.ts";
import { paths } from "../navigation/routes.ts";
import { MasterKeyDialog } from "../node/MasterKeyDialog.ts";
import { MasterKeyCommandsLive } from "../node/nodeCommands.ts";
import { NewOrganisationDialog } from "../org/NewOrganisationDialog.ts";
import { CreateOrganisation } from "../org/orgCommands.ts";
import { CreateProjectDialog } from "../projects/CreateProjectDialog.ts";
import { CustomizeProjectDialog } from "../projects/CustomizeProjectDialog.ts";
import { DeleteProjectDialog, LeaveProject } from "../projects/DeleteProjectDialog.ts";
import { Dialog } from "../ui/Dialog.ts";
import { Icon, type IconName } from "../ui/Icons.ts";
import { ShellDialogs, ShellDialogsMessage } from "./ShellDialogs.ts";

const Drawn = <M>(h: Html.H<M>, icon: IconName) =>
  h.span
    .class("inline-grid size-6 place-items-center rounded-md bg-muted align-middle")
    .children(Icon(h, icon));

const Step = <M, const C extends View.Children<M>>(h: Html.H<M>, at: number, children: C) =>
  h.li
    .class("flex items-center gap-3")
    .children(
      h.span
        .class(
          "grid size-7 shrink-0 place-items-center rounded-full bg-muted text-xs font-semibold tabular-nums",
        )
        .attr("aria-hidden", "true")
        .children(`${at}`),
      h.span.class("min-w-0 flex-1 leading-6").children(children),
    );

/** iOS has no install prompt, so this says how to add the panel to the Home Screen. */
const InstallHelp = <M>(h: Html.H<M>, options: { readonly open: boolean; readonly onClose: M }) =>
  Dialog(h, {
    key: "install-help",
    open: options.open,
    onClose: options.onClose,
    title: "Install Alloco",
    description: "Open it from your Home Screen, full screen, like any other app.",
    body: () => [
      h.ol
        .class("flex flex-col gap-3 pb-1")
        .children(
          Step(h, 1, [
            "Tap ",
            Drawn(h, "shareIos"),
            " Share: in the ",
            Drawn(h, "textStart"),
            " menu beside the address, or in the toolbar.",
          ]),
          Step(h, 2, [
            "Choose ",
            Drawn(h, "plusSquare"),
            " Add to Home Screen, under View More if it is not shown.",
          ]),
          Step(h, 3, ["Tap Add."]),
        ),
    ],
  });

const AskedDialogsMessage = UiSchema.TaggedEnum({
  Closed: {},
  Created: { orgId: Ids.OrgId },
  ClosedDelete: { project: Schema.toType(Catalog.Project), confirmed: Schema.Boolean },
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
    ClosedDelete: ($, { project, confirmed }) => {
      const closed = $.send(ShellDialogs, close);
      return confirmed
        ? closed.run(
            LeaveProject.make({
              projectId: project.id,
              home: paths.home(project.organisationId),
            }).pipe(Command.asNoop),
          )
        : closed;
    },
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
      asked?._tag === "DeleteProject"
        ? DeleteProjectDialog(h, {
            key: `delete:${asked.project.id}`,
            props: { target: asked.project },
            onEmit: {
              Closed: ({ confirmed }) =>
                AskedDialogsMessage.ClosedDelete({ project: asked.project, confirmed }),
            },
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
    LeaveProject.layer,
  ]),
);
