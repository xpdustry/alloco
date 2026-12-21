import type { Schemas } from "../api/client.ts";
import { ScopeLabel } from "../navigation/SettingsNav.tsx";
import { useShell } from "../navigation/shell.ts";
import { PermissionOutline } from "../org/PermissionOutline.tsx";
import { CopyableId } from "../ui/CopyButton.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Page } from "../ui/Page.tsx";
import { Avatar, AvatarFallback } from "../ui/shadcn/avatar.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "../ui/shadcn/popover.tsx";
import { Sessions } from "./Sessions.tsx";
import { Tokens } from "./Tokens.tsx";

function NodeAccess({ held }: { readonly held: Schemas["Me"]["node"] }) {
  const permissions = new Set(held);
  return (
    <Popover>
      <PopoverTrigger render={<Button variant="outline" aria-label="Node access" />}>
        <Icon name="shield" />
        <span>
          <span className="phone:hidden">Node </span>Access
        </span>
      </PopoverTrigger>
      <PopoverContent align="end" className="overflow-y-auto px-3 py-1">
        <PopoverTitle className="border-b py-2">Node-wide permissions</PopoverTitle>
        {held.length === 0 ? (
          <p className="py-3 text-sm text-muted-foreground">Nothing on the node itself.</p>
        ) : (
          <PermissionOutline
            label="Node-wide permissions"
            held={permissions}
            listed={(permission) => permissions.has(permission)}
            className="my-2 border-0"
          />
        )}
      </PopoverContent>
    </Popover>
  );
}

export function Account({ me, org }: { readonly me: Schemas["Me"]; readonly org: string | null }) {
  const heading =
    useShell() === "phone"
      ? {
          title: me.person.username,
          icon: (
            <Avatar aria-hidden size="lg">
              <AvatarFallback className="text-base font-semibold">
                {me.person.username.charAt(0).toUpperCase()}
              </AvatarFallback>
            </Avatar>
          ),
        }
      : {
          eyebrow: <ScopeLabel scope="you" name={me.person.username} />,
          title: "Account & tokens",
        };
  return (
    <Page
      headerClassName="flex-row items-center justify-between"
      {...heading}
      description={<CopyableId id={me.person.id} what="Person ID" />}
      actions={<NodeAccess held={me.node} />}
    >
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
    </Page>
  );
}
