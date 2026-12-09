import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { allowancesQuery, tokensQuery, useRevokeToken } from "../api/auth.ts";
import type { Schemas } from "../api/client.ts";
import { remoteOf } from "../api/remote.ts";
import { actionTitle } from "../approvals/requestWords.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { SortedTable, Td, Tr } from "../ui/DataTable.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded, Remote } from "../ui/Loaded.tsx";
import { Time, useNow } from "../ui/Time.tsx";
import { GrantChips } from "./GrantChips.tsx";
import { EditTokenDialog, MintTokenDialog } from "./TokenDialog.tsx";
import { type GrantDirectory, useGrantDirectory } from "./useGrantDirectory.ts";

function RevokeDialog({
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
      Any client using this token will lose access immediately, and its session approvals will end.
      Revoked tokens cannot be restored, so you will need to create a new one.
    </ConfirmDialog>
  );
}

const isLive = (token: Schemas["AgentToken"], now: number) =>
  token.revokedAt === null && (token.expiresAt === null || Date.parse(token.expiresAt) > now);

function TokenState({ token }: { readonly token: Schemas["AgentToken"] }) {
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
  return (
    <Tr>
      <Td className="max-w-48 truncate font-medium">{token.name}</Td>
      <Td>
        <GrantChips directory={directory} grants={token.grants} />
      </Td>
      <Td className="whitespace-nowrap text-muted-foreground">
        {token.lastUsedAt === null ? "Never used" : <Time at={token.lastUsedAt} />}
      </Td>
      <Td className="whitespace-nowrap text-muted-foreground">
        {token.expiresAt === null ? "Never" : <Time at={token.expiresAt} />}
      </Td>
      <Td className="text-right">
        {isLive(token, now) ? (
          <span className="inline-flex gap-1.5">
            <Button size="sm" variant="ghost" onClick={onEdit}>
              <Icon name="edit" />
              Edit
            </Button>
            <Button size="sm" variant="destructive" onClick={onRevoke}>
              Revoke
            </Button>
          </span>
        ) : (
          <TokenState token={token} />
        )}
      </Td>
    </Tr>
  );
}

function Allowances() {
  const allowances = remoteOf(useQuery(allowancesQuery), (data) => data.allowances);
  if (allowances.state === "loading" || allowances.state === "empty") return null;
  return (
    <Card>
      <CardHeader
        title="Session approvals"
        description="Actions approved for this session. They expire automatically, or sooner if permissions or the token change."
      />
      <Remote data={allowances} className="m-4">
        {(list) => (
          <ul className="divide-y divide-border/60">
            {list.map((allowance) => (
              <li
                key={allowance.id}
                className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm"
              >
                <span>{actionTitle(allowance.action)}</span>
                <span className="text-xs text-muted-foreground">
                  Expires <Time at={allowance.expiresAt} />
                </span>
              </li>
            ))}
          </ul>
        )}
      </Remote>
    </Card>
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
      <Card>
        <CardHeader
          title="Agent tokens"
          description="For the CLI, MCP, and scripts. A token can never exceed your own permissions."
          actions={
            directory.orgs.length === 0 && directory.failure === null ? undefined : (
              <Button size="sm" variant="default" onClick={() => setMinting(true)}>
                <Icon name="plus" />
                New token
              </Button>
            )
          }
        />
        <Loaded query={tokens} className="m-4">
          {({ tokens: list }) =>
            list.length === 0 ? (
              <EmptyState icon="key" title="No agent tokens yet">
                Create a token to let an agent or script access your servers with scoped
                permissions.
              </EmptyState>
            ) : (
              <SortedTable
                columns={[
                  "Name",
                  "Permissions",
                  "Last used",
                  "Expires",
                  { label: "Actions", hidden: true },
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
      </Card>
      <Allowances />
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
