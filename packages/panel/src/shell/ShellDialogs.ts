import { Catalog, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

export const Asked = UiSchema.TaggedEnum({
  /** `forServer` continues to a first server in the new project. */
  NewProject: { orgId: Ids.OrgId, forServer: Schema.Boolean },
  CustomizeProject: { project: Schema.toType(Catalog.Project) },
  DeleteProject: { project: Schema.toType(Catalog.Project) },
  NewOrganisation: {},
  InstallHelp: {},
  SwitchServer: {},
  SwitchWorkspace: {},
  SaveMasterKey: {},
});
export type Asked = typeof Asked.Type;

export const ShellDialogsMessage = UiSchema.TaggedEnum({
  Asked: { asked: Asked },
  Closed: {},
});

/**
 * The dialogs that several places open. They live above the sidebar and the dock, so a rotation
 * that swaps one for the other keeps the draft.
 */
export const ShellDialogs = Html.component({
  name: "ShellDialogs",
  model: Schema.Struct({ asked: Schema.NullOr(Asked) }),
  message: ShellDialogsMessage,
  shares: { value: ({ model }) => model.asked, receives: ["Asked", "Closed"] },
}).make({
  init: () => ({ asked: null }),
  update: {
    Asked: ($, { asked }) => $.set({ asked }),
    Closed: ($) => $.set({ asked: null }),
  },
  parts: (_, model) => model,
});

export const ask = (asked: Asked) => ShellDialogsMessage.Asked({ asked });
