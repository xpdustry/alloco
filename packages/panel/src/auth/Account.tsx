import type { Schemas } from "../api/client.ts";
import { metaOf } from "../navigation/routes.ts";
import { ScopeLabel } from "../navigation/SettingsNav.tsx";
import { PermissionOutline } from "../org/PermissionOutline.tsx";
import { CopyValue } from "../ui/CopyValue.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Page } from "../ui/Page.tsx";
import { ROUND } from "../ui/ScreenHeader.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "../ui/shadcn/popover.tsx";
import { Appearance } from "./Appearance.tsx";
import { IdRow } from "./IdRow.tsx";
import { Sessions } from "./Sessions.tsx";
import { Tokens } from "./Tokens.tsx";

function NodeAccess({
  held,
  round = false,
}: {
  readonly held: Schemas["Me"]["node"];
  /** Just the shield, in a phone's header. */
  readonly round?: boolean;
}) {
  const permissions = new Set(held);
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            variant="outline"
            aria-label="Node access"
            className={round ? ROUND : undefined}
          />
        }
      >
        <Icon name="shield" />
        {round ? null : "Node access"}
      </PopoverTrigger>
      <PopoverContent align="end" className="overflow-y-auto px-3 py-1">
        <PopoverTitle className="border-b py-2">Node-wide permissions</PopoverTitle>
        {held.length === 0 ? (
          <p className="py-3 text-sm text-muted-foreground">Nothing on the node itself.</p>
        ) : (
          <div className="py-2">
            <PermissionOutline
              label="Node-wide permissions"
              held={permissions}
              listed={(permission) => permissions.has(permission)}
              flush
            />
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function Account({ me, org }: { readonly me: Schemas["Me"]; readonly org: string | null }) {
  return (
    <Page
      headerClassName="flex-row items-center justify-between"
      width="form"
      scope="you"
      eyebrow={<ScopeLabel scope="you" name={me.person.username} />}
      title="Account & tokens"
      description={<CopyValue text={me.person.id} what="Person ID" long="unfold" />}
      actions={<NodeAccess held={me.node} />}
      up={metaOf({ page: "account" }).parent}
      phone={{ meta: me.person.username, actions: <NodeAccess held={me.node} round /> }}
    >
      <Appearance />
      {me.viewing ? (
        <EmptyState icon="lock" title="Only for them">
          {me.person.username}’s agent tokens and sessions are theirs alone to see.
        </EmptyState>
      ) : (
        <>
          <Tokens org={org} />
          <Sessions />
        </>
      )}
      <IdRow id={me.person.id} what="Person ID" />
    </Page>
  );
}
