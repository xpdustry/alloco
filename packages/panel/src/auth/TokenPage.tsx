import { TokenExtension } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { tokensQuery, useUpdateToken } from "../api/auth.ts";
import type { Schemas } from "../api/client.ts";
import { Link } from "../navigation/Link.tsx";
import { navigate, paths, useRoutePath, useRouteSearch } from "../navigation/router.ts";
import { LEVEL_LABELS } from "../org/grid.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardBody, CardHeader, Detail } from "../ui/Card.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Page } from "../ui/Page.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Time, useNow } from "../ui/Time.tsx";
import { byPlace, type Change, planExtension } from "./extension.ts";
import { GrantChips, levelText } from "./GrantChips.tsx";
import { placeLabel } from "./grants.ts";
import { EditTokenDialog } from "./TokenDialog.tsx";
import { isLive, RevokeDialog, TokenState } from "./Tokens.tsx";
import { type GrantDirectory, useGrantDirectory } from "./useGrantDirectory.ts";

type Token = Schemas["AgentToken"];

function InvalidLink() {
  return (
    <EmptyState
      icon="alert"
      title="This link is not valid for your account"
      className="py-16"
      action={
        <Link to={paths.account} className="text-sm underline">
          Go to your tokens
        </Link>
      }
    >
      It may be incomplete, ask for a token that is not yours, or name one that was revoked or has
      expired. Nothing was changed.
    </EmptyState>
  );
}

function ChangeLine({ change }: { readonly change: Change }) {
  const what = levelText(change.addition);
  if (change.state === "held") {
    return (
      <li className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        <span>{what}</span>
        <Badge tone="neutral">Already granted</Badge>
      </li>
    );
  }
  return (
    <li className="flex flex-wrap items-center gap-2 text-sm">
      <span className="font-medium">{what}</span>
      {change.from === null ? (
        <Badge tone="success">New</Badge>
      ) : (
        <Badge tone="warning">Raised from {LEVEL_LABELS[change.from].toLowerCase()}</Badge>
      )}
    </li>
  );
}

function ExtensionCard({
  token,
  extension,
  directory,
}: {
  readonly token: Token;
  readonly extension: TokenExtension.Extension;
  readonly directory: GrantDirectory;
}) {
  const update = useUpdateToken();
  const plan = planExtension(token.grants, extension.add);
  const done = () => navigate(paths.token(token.id), { replace: true });
  return (
    <Card>
      <CardHeader
        title={`Add permissions to ${token.name}?`}
        description="An agent using this token asked for more than it holds. It gets them only if you confirm, and never more than you hold yourself."
      />
      <CardBody className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">
            Reason written by the agent
          </span>
          {extension.reason === null ? (
            <p className="text-sm text-muted-foreground">The agent gave no reason.</p>
          ) : (
            <blockquote className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm break-words whitespace-pre-wrap">
              {extension.reason}
            </blockquote>
          )}
        </div>
        <ul className="flex flex-col gap-3">
          {[...byPlace(plan.changes)].map(([scope, changes]) => (
            <li key={scope} className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-muted-foreground">
                On {placeLabel(directory.places, scope)}
              </span>
              <ul className="flex flex-col gap-1">
                {changes.map((change) => (
                  <ChangeLine key={change.addition.category} change={change} />
                ))}
              </ul>
            </li>
          ))}
        </ul>
        {plan.adds ? null : (
          <p className="text-sm text-muted-foreground">
            This token already holds everything this link asks for.
          </p>
        )}
        <ProblemBanner error={update.error} />
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" disabled={update.isPending} onClick={done}>
            {plan.adds ? "Cancel" : "Close"}
          </Button>
          {plan.adds ? (
            <Button
              variant="default"
              loading={update.isPending}
              onClick={() =>
                update.mutate(
                  { tokenId: token.id, update: { grants: [...plan.grants] } },
                  { onSuccess: done },
                )
              }
            >
              Confirm
            </Button>
          ) : null}
        </div>
      </CardBody>
    </Card>
  );
}

function TokenCard({
  token,
  directory,
}: {
  readonly token: Token;
  readonly directory: GrantDirectory;
}) {
  const now = useNow();
  const [asking, setAsking] = useState<"edit" | "revoke" | null>(null);
  const live = isLive(token, now);
  return (
    <Card>
      <CardHeader
        title="Token"
        actions={
          live ? (
            <span className="inline-flex gap-1.5">
              <Button size="sm" variant="ghost" onClick={() => setAsking("edit")}>
                <Icon name="edit" />
                Edit
              </Button>
              <Button size="sm" variant="destructive" onClick={() => setAsking("revoke")}>
                Revoke
              </Button>
            </span>
          ) : (
            <TokenState token={token} />
          )
        }
      />
      <CardBody className="flex flex-col gap-4">
        <dl className="grid gap-4 sm:grid-cols-3">
          <Detail label="Created">
            <Time at={token.createdAt} />
          </Detail>
          <Detail label="Last used">
            {token.lastUsedAt === null ? "Never used" : <Time at={token.lastUsedAt} />}
          </Detail>
          <Detail label="Expires">
            {token.expiresAt === null ? "Never" : <Time at={token.expiresAt} />}
          </Detail>
        </dl>
        <div className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">Permissions</span>
          <GrantChips directory={directory} grants={token.grants} all />
        </div>
      </CardBody>
      {asking === "edit" ? <EditTokenDialog token={token} onClose={() => setAsking(null)} /> : null}
      {asking === "revoke" ? <RevokeDialog token={token} onClose={() => setAsking(null)} /> : null}
    </Card>
  );
}

/**
 * One of the person's tokens. With `?add=…`, the stateless link an agent's 403 points its owner to:
 * nothing is granted until the owner confirms here.
 */
export function TokenPage({ token: tokenId }: { readonly token: string }) {
  const tokens = useQuery(tokensQuery);
  const directory = useGrantDirectory();
  const now = useNow();
  const path = useRoutePath();
  const search = useRouteSearch();
  const asked = new URLSearchParams(search).has("add");
  const extension = asked ? TokenExtension.parse(path, search) : undefined;
  const token = tokens.data?.tokens.find((each) => each.id === tokenId);
  return (
    <Page
      title={token?.name ?? "Agent token"}
      eyebrow={
        <Link to={paths.account} className="hover:underline">
          Account
        </Link>
      }
    >
      <Loaded query={tokens}>
        {({ tokens: list }) => {
          const found = list.find((each) => each.id === tokenId);
          if (asked) {
            return extension === undefined ||
              found === undefined ||
              extension.tokenId !== found.id ||
              !isLive(found, now) ? (
              <InvalidLink />
            ) : (
              <>
                <ExtensionCard token={found} extension={extension} directory={directory} />
                <TokenCard token={found} directory={directory} />
              </>
            );
          }
          return found === undefined ? (
            <EmptyState
              icon="key"
              title="Token not found"
              className="py-16"
              action={
                <Link to={paths.account} className="text-sm underline">
                  Go to your tokens
                </Link>
              }
            >
              It is not one of your agent tokens.
            </EmptyState>
          ) : (
            <TokenCard token={found} directory={directory} />
          );
        }}
      </Loaded>
    </Page>
  );
}
