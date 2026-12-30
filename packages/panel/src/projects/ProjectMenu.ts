import { Catalog } from "@alloco/contract";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { AccountOrgNodeClient } from "../access/accountOrgNodeApi.ts";
import { UpdatePin } from "../account/accountCommands.ts";
import { GoTo } from "../navigation/Navigation.ts";
import { paths } from "../navigation/routes.ts";
import { Asked, ask, ShellDialogs } from "../shell/ShellDialogs.ts";
import { Hint } from "../ui/Hint.ts";
import { Icon, type IconName } from "../ui/Icons.ts";
import { Menu, type MenuEntry } from "../ui/Menu.ts";
import { failureNotice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { Viewport } from "../ui/Viewport.ts";

const Action = Schema.Literals(["pin", "server", "customize", "delete"]);
type Action = typeof Action.Type;
const isAction = Schema.is(Action);

const ProjectMenuMessage = UiSchema.TaggedEnum({
  Picked: { action: Action },
  SettledPin: {},
  FailedPin: { problem: Problem },
});

const SHORTCUT =
  "group/button touch-target relative inline-flex size-6 shrink-0 items-center justify-center rounded-[min(var(--radius-md),10px)] outline-none focus-visible:ring-3 focus-visible:ring-ring/35 hover:bg-muted hover:text-foreground pointer-coarse:size-8 [&_svg]:size-3";

const LOOKS = {
  header:
    "touch-target relative inline-flex size-8 shrink-0 items-center justify-center rounded-full border border-white/20 bg-sidebar/85 p-0 text-foreground shadow-sm backdrop-blur-xl focus-ring hover:bg-sidebar active:bg-accent dark:border-white/20 dark:bg-sidebar/85 dark:hover:bg-sidebar",
  tile: "touch-target relative z-10 ends-row inline-flex size-7 shrink-0 items-center justify-center rounded-[min(var(--radius-md),12px)] text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/35 aria-expanded:bg-muted aria-expanded:text-foreground pointer-coarse:size-8",
  phone:
    "touch-target relative inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground focus-ring active:bg-accent",
  sidebar:
    "absolute top-1 right-1 flex aspect-square w-6 items-center justify-center rounded-md p-0 text-sidebar-foreground focus-ring-inset group-data-[collapsible=icon]:hidden peer-hover/menu-button:text-sidebar-accent-foreground after:absolute after:-inset-2.5 after:hidden hover:bg-sidebar-accent hover:text-sidebar-accent-foreground motion-safe:transition-transform pointer-coarse:top-1! pointer-coarse:right-1 pointer-coarse:size-8 pointer-coarse:after:-inset-1.5 pointer-coarse:after:block [&>svg]:size-4 [&>svg]:shrink-0",
} as const;

const pinLabel = (pinned: boolean, phone: boolean) => {
  if (phone) return pinned ? "Unpin" : "Pin to top";
  return pinned ? "Unpin from sidebar" : "Pin to sidebar";
};

const ProjectMenuNoDeps = Html.component({
  name: "ProjectMenu",
  props: Schema.Struct({
    project: Schema.toType(Catalog.Project),
    pinned: Schema.Boolean,
    canCreate: Schema.Boolean,
    canCustomize: Schema.Boolean,
    canDelete: Schema.Boolean,
    look: Schema.Literals(["header", "tile", "phone", "sidebar"]),
  }),
  model: Schema.Struct({}),
  message: ProjectMenuMessage,
  reads: { viewport: Viewport },
}).make({
  init: () => ({}),
  update: {
    Picked: ($, { action }) => {
      const { project, pinned } = $.props;
      if (action === "customize")
        return $.send(ShellDialogs, ask(Asked.CustomizeProject({ project })));
      if (action === "delete") return $.send(ShellDialogs, ask(Asked.DeleteProject({ project })));
      if (action === "server")
        return $.run(
          GoTo.make({
            to: paths.newServer(project.id, undefined, project.organisationId),
          }).pipe(Command.asNoop),
        );
      return $.run(
        UpdatePin.make({ payload: { pin: { projectId: project.id }, pinned: !pinned } }).pipe(
          Command.match({
            onSuccess: () => ProjectMenuMessage.SettledPin(),
            onFailure: (error) => ProjectMenuMessage.FailedPin({ problem: problemOf(error) }),
          }),
        ),
      );
    },
    SettledPin: ($) => $.model,
    FailedPin: ($, { problem }) =>
      $.send(
        ToastProvider,
        failureNotice(
          `Could not ${$.props.pinned ? "unpin" : "pin"} ${$.props.project.name}`,
          problem,
        ),
      ),
  },
  view: (h) => {
    const { project, pinned, canCreate, canCustomize, canDelete, look } = h.props;
    const phone = h.reads.viewport.shell === "phone";
    const sidebar = look === "sidebar";
    const entries: ReadonlyArray<MenuEntry> = [
      { value: "pin", label: pinLabel(pinned, phone), icon: pinned ? "pinOff" : "pin" },
      ...(canCreate ? [{ value: "server", label: "New server", icon: "plus" } as const] : []),
      ...(canCustomize
        ? [{ value: "customize", label: "Customize…", icon: "palette", separated: true } as const]
        : []),
      ...(canDelete
        ? [
            {
              value: "delete",
              label: "Delete…",
              icon: "trash",
              danger: true,
              separated: true,
            } as const,
          ]
        : []),
    ];
    const shortcut = (
      action: Action,
      icon: IconName,
      text: string,
      label: string,
      attrs: Readonly<Record<string, string>> = {},
    ) =>
      Hint(h, {
        key: action,
        props: { text, label, look: SHORTCUT, attrs },
        onEmit: { Pressed: () => ProjectMenuMessage.Picked({ action }) },
        slots: { content: Icon(h, icon) },
      });
    return h.div.class("contents").children(
      sidebar
        ? h.div
            .key("shortcuts")
            .class(
              "absolute inset-y-0 right-1 hidden items-center gap-0.5 text-muted-foreground group-data-[collapsible=icon]:hidden",
            )
            .attr("data-project-shortcuts", "")
            .children(
              shortcut(
                "pin",
                pinned ? "pinOff" : "pin",
                pinLabel(pinned, false),
                pinned ? `Unpin ${project.name} from sidebar` : `Pin ${project.name} to sidebar`,
              ),
              canCustomize
                ? shortcut(
                    "customize",
                    "palette",
                    "Customize project",
                    `Customize ${project.name}`,
                    {
                      "aria-haspopup": "dialog",
                    },
                  )
                : null,
              canCreate
                ? shortcut("server", "plus", "New server", `New server in ${project.name}`)
                : null,
            )
        : null,
      Menu(h, {
        key: "menu",
        props: {
          label: `Actions for ${project.name}`,
          entries,
          look: LOOKS[look],
          ...(sidebar
            ? {
                side: "right" as const,
                align: "start" as const,
                attrs: { "data-sidebar": "menu-action" },
              }
            : {}),
        },
        onEmit: {
          Picked: ({ value }) =>
            ProjectMenuMessage.Picked({
              action: isAction(value) ? value : "pin",
            }),
        },
        slots: { trigger: Icon(h, "more") },
      }),
    );
  },
});

export const ProjectMenu = ProjectMenuNoDeps.pipe(
  Component.provide(UpdatePin.layerLasting.pipe(Layer.provide(AccountOrgNodeClient.layer))),
);
