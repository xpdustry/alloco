import { Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { OpenPath } from "../navigation/Navigation.ts";
import { paths } from "../navigation/routes.ts";
import { InvitesSection } from "./InvitesSection.ts";
import { PeopleWithAccess } from "./PeopleWithAccess.ts";

const OrgMembersMessage = UiSchema.TaggedEnum({ ClearedRole: {} });

export const OrgMembersTab = Html.component({
  name: "OrgMembersTab",
  props: Schema.Struct({ orgId: Ids.OrgId, roleId: Schema.NullOr(Ids.RoleId) }),
  model: Schema.Struct({}),
  message: OrgMembersMessage,
})
  .make({
    init: () => ({}),
    update: {
      ClearedRole: ($) =>
        $.run(
          OpenPath.make({
            to: paths.organisation($.props.orgId, "members"),
            replace: true,
          }).pipe(Command.asNoop),
        ),
    },
    view: (h) => {
      const { orgId, roleId } = h.props;
      return h.div.class("flex flex-col gap-6").children(
        PeopleWithAccess(h, {
          key: "people",
          props: { target: { kind: "org", org: orgId }, title: null, roleId },
          onEmit: { ClearedRole: () => OrgMembersMessage.ClearedRole() },
        }),
        InvitesSection(h, { key: "invites", props: { home: orgId, scope: null } }),
      );
    },
  })
  .pipe(Component.provide(OpenPath.layer));
