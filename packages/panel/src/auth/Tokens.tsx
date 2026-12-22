import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { tokensQuery, useRevokeToken } from "../api/auth.ts";
import type { Schemas } from "../api/client.ts";
import { Link } from "../navigation/Link.tsx";
import { navigate, paths } from "../navigation/router.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { SortedTable, Td, Tr } from "../ui/DataTable.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Group, Words } from "../ui/Group.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Button as MenuButton } from "../ui/shadcn/button.tsx";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "../ui/shadcn/dropdown-menu.tsx";
import { formatRelative, useNow } from "../ui/Time.tsx";
import { GrantChips } from "./GrantChips.tsx";
import { EditTokenDialog, MintTokenDialog } from "./TokenDialog.tsx";
import { type GrantDirectory, useGrantDirectory } from "./useGrantDirectory.ts";

export function RevokeDialog({
  token,
  onClose,
}: {
  readonly token: Schemas["AgentToken"];
  readonly onClose: () => void;
}) {
  const revoke = useRevokeToken();
  return (
    <ConfirmDialog
      title={`Revoke ${token.name}?`}
      confirmLabel="Revoke token"
      pending={revoke.isPending}
      error={revoke.error}
      onClose={onClose}
      onConfirm={() => revoke.mutate(token.id, { onSuccess: onClose })}
    >
      Clients using this token will lose access immediately. You can’t undo this.
    </ConfirmDialog>
  );
}

export const isLive = (token: Schemas["AgentToken"], now: number) =>
  token.revokedAt === null && (token.expiresAt === null || Date.parse(token.expiresAt) > now);

export function TokenState({ token }: { readonly token: Schemas["AgentToken"] }) {
  return token.revokedAt === null ? <Badge>Expired</Badge> : <Badge>Revoked</Badge>;
}

const TOKEN_SORTS = {
  Name: (token: Schemas["AgentToken"]) => token.name,
  "Last used": (token: Schemas["AgentToken"]) =>
    token.lastUsedAt === null ? null : Date.parse(token.lastUsedAt),
  Expires: (token: Schemas["AgentToken"]) =>
    token.expiresAt === null ? null : Date.parse(token.expiresAt),
};

function TokenRow({
  token,
  directory,
  onEdit,
  onRevoke,
}: {
  readonly token: Schemas["AgentToken"];
  readonly directory: GrantDirectory;
  readonly onEdit: () => void;
  readonly onRevoke: () => void;
}) {
  const now = useNow();
  const live = isLive(token, now);
  return (
    <Tr
      className={cn(
        "relative @max-2xl:grid @max-2xl:grid-cols-label-value @max-2xl:gap-y-1 @max-2xl:px-4 @max-2xl:py-2.5 @max-2xl:[&>td]:h-auto @max-2xl:[&>td]:px-0",
        !live && "text-muted-foreground",
      )}
    >
      <Td className="min-w-0 pl-4 font-medium">
        <Link
          to={paths.token(token.id)}
          className="flex min-w-0 items-center gap-2 outline-none after:absolute after:inset-0 after:z-1 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
        >
          <Icon name="key" className="size-3.5 text-muted-foreground" />
          <span className="truncate">{token.name}</span>
        </Link>
      </Td>
      <Td className="min-w-0 @max-2xl:col-start-1 @max-2xl:row-start-2">
        <GrantChips directory={directory} grants={token.grants} followsOwner={token.followsOwner} />
      </Td>
      <Td className="text-xs text-muted-foreground tabular-nums @max-2xl:col-start-1 @max-2xl:row-start-3">
        {token.lastUsedAt === null ? (
          "Never used"
        ) : (
          <>
            <span className="@2xl:sr-only">Used </span>
            <time dateTime={token.lastUsedAt}>{formatRelative(token.lastUsedAt, now)}</time>
          </>
        )}
        {live ? (
          <span className="ml-3 whitespace-nowrap @2xl:hidden">
            {token.expiresAt === null ? (
              "Never expires"
            ) : (
              <>
                Expires{" "}
                <time dateTime={token.expiresAt}>{formatRelative(token.expiresAt, now)}</time>
              </>
            )}
          </span>
        ) : null}
      </Td>
      <Td className="text-xs whitespace-nowrap text-muted-foreground @max-2xl:hidden">
        {token.expiresAt === null ? (
          "Never"
        ) : (
          <time dateTime={token.expiresAt}>{formatRelative(token.expiresAt, now)}</time>
        )}
      </Td>
      <Td className="pr-4 text-right @max-2xl:col-start-2 @max-2xl:row-span-3 @max-2xl:row-start-1 @max-2xl:flex @max-2xl:items-center @max-2xl:self-center">
        {live ? null : <TokenState token={token} />}
        {/* Expired, it lets nobody in, but stays listed until it is revoked. */}
        {token.revokedAt === null ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <MenuButton
                  variant="ghost"
                  size="icon-sm"
                  className="relative z-2 ends-row"
                  aria-label={`Actions for ${token.name}`}
                />
              }
            >
              <Icon name="more" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {live ? (
                <DropdownMenuItem onClick={onEdit}>
                  <Icon name="edit" />
                  Edit
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem variant="destructive" onClick={onRevoke}>
                <Icon name="trash" />
                Revoke…
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </Td>
    </Tr>
  );
}

export function Tokens({ org }: { readonly org: string | null }) {
  const tokens = useQuery(tokensQuery);
  const directory = useGrantDirectory();
  const [minting, setMinting] = useState(false);
  const [editing, setEditing] = useState<Schemas["AgentToken"] | null>(null);
  const [revoking, setRevoking] = useState<Schemas["AgentToken"] | null>(null);
  return (
    <>
      <Group
        className="@container"
        icon="bot"
        title="Agent tokens"
        count={tokens.data?.tokens.length}
        actions={
          directory.places.length === 0 && directory.failure === null ? undefined : (
            <>
              <Button onClick={() => navigate(paths.connect)}>
                <Icon name="plug" className="@max-md/group:hidden" />
                <Words rest="agent">Connect</Words>
              </Button>
              <Button onClick={() => setMinting(true)}>
                <Icon name="plus" className="@max-md/group:hidden" />
                <Words rest="token">New</Words>
              </Button>
            </>
          )
        }
      >
        <Loaded query={tokens} className="m-4">
          {({ tokens: list }) =>
            list.length === 0 ? (
              <EmptyState icon="key" title="No agent tokens yet">
                Choose what the CLI, MCP or a script can access.
              </EmptyState>
            ) : (
              <SortedTable
                className={cn(
                  "table-fixed @max-2xl:block @max-2xl:[&_tbody]:block @2xl:[&_td]:h-12 @max-2xl:[&_th]:flex-1 @max-2xl:[&_th]:bg-transparent @max-2xl:[&_thead]:block @max-2xl:[&_thead_tr]:flex",
                  list.length === 1 && "@max-2xl:[&_thead]:hidden",
                )}
                columns={[
                  { label: "Name", className: "w-1/4 pl-4" },
                  { label: "Permissions", className: "@max-2xl:hidden" },
                  { label: "Last used", className: "w-26" },
                  { label: "Expires", className: "w-26" },
                  { label: "Actions", hidden: true, className: "w-21 @max-2xl:hidden" },
                ]}
                rows={list}
                sortBy={TOKEN_SORTS}
              >
                {(token) => (
                  <TokenRow
                    key={token.id}
                    token={token}
                    directory={directory}
                    onEdit={() => setEditing(token)}
                    onRevoke={() => setRevoking(token)}
                  />
                )}
              </SortedTable>
            )
          }
        </Loaded>
      </Group>
      {minting ? <MintTokenDialog org={org} onClose={() => setMinting(false)} /> : null}
      {editing === null ? null : (
        <EditTokenDialog token={editing} onClose={() => setEditing(null)} />
      )}
      {revoking === null ? null : (
        <RevokeDialog token={revoking} onClose={() => setRevoking(null)} />
      )}
    </>
  );
}
