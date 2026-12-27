import { Access } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Html } from "effect/ui/html";

import { paths } from "../navigation/routes.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { Together } from "../ui/Together.ts";
import { Viewport } from "../ui/Viewport.ts";
import { ActiveSessionsSection } from "./ActiveSessionsSection.ts";
import { AgentTokensTab } from "./AgentTokensTab.ts";
import { AppearanceSection } from "./AppearanceSection.ts";
import { NodeAccess } from "./NodeAccess.ts";
import { IdRow } from "./shared/IdRow.ts";
import { ScopedPage } from "./shared/ScopedPage.ts";

export const AccountSettingsScreen = Html.component({
  name: "AccountSettingsScreen",
  props: Schema.Struct({ me: Access.Me }),
  model: Schema.Struct({}),
  message: Schema.Never,
  reads: { viewport: Viewport },
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const { person, node, viewing } = h.props.me;
    return ScopedPage(h, {
      scope: "you",
      owner: person.username,
      id: { text: person.id, what: "Person ID" },
      shell: h.reads.viewport.shell,
      title: "Account & tokens",
      phoneMeta: person.username,
      actions: [NodeAccess(h, { held: node })],
      phoneActions: [NodeAccess(h, { held: node, round: true })],
      up: { to: paths.settings, label: "Settings" },
      width: "form",
      children: [
        AppearanceSection(h, { key: "appearance" }),
        viewing === null
          ? null
          : EmptyState(h, {
              icon: "lock",
              title: "Only for them",
              description: `${person.username}’s agent tokens and sessions are theirs alone to see.`,
            }).key("private"),
        Together(h, {
          key: "yours",
          children: [
            viewing === null ? AgentTokensTab(h, { key: "tokens" }) : null,
            viewing === null ? ActiveSessionsSection(h, { key: "sessions" }) : null,
            IdRow(h, { shell: h.reads.viewport.shell, id: { text: person.id, what: "Person ID" } }),
          ],
        }),
      ],
    });
  },
});
