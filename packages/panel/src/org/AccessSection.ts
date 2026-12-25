import type { Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Html } from "effect/ui/html";

import { AccessPlace, scopeOfPlace } from "./accessByPlace.ts";
import { InvitesSection } from "./InvitesSection.ts";
import { PeopleWithAccess } from "./PeopleWithAccess.ts";
import { ServerSharesSection } from "./ServerSharesSection.ts";

const Target = Schema.Union([AccessPlace.members[2], AccessPlace.members[3]]);

/** Who can do what on a project or a server, and the invites and shares that let more in. */
export const AccessSection = Html.component({
  name: "AccessSection",
  props: Schema.Struct({ target: Target }),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const { target } = h.props;
    const orgId: Ids.OrgId = target.org;
    return h.div.class("contents").children(
      PeopleWithAccess(h, {
        key: "people",
        props: { target, title: "Who has access", roleId: null },
      }),
      InvitesSection(h, {
        key: "invites",
        props: { home: orgId, scope: scopeOfPlace(target) },
      }),
      target.kind === "unit"
        ? ServerSharesSection(h, { key: "shares", props: { orgId, unitId: target.unit } })
        : null,
    );
  },
});
