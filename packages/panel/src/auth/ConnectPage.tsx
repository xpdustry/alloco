import { useState } from "react";

import { useApprovePairing, useDenyPairing, usePreviewPairing } from "../api/auth.ts";
import type { Schemas } from "../api/client.ts";
import { isNotFound } from "../api/problem.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { Button } from "../ui/Button.tsx";
import { Card, CardBody } from "../ui/Card.tsx";
import { CopyField } from "../ui/CopyButton.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Field, Input } from "../ui/Field.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Page } from "../ui/Page.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Time } from "../ui/Time.tsx";
import { TokenForm, useNewToken } from "./TokenDialog.tsx";

interface Request {
  readonly code: string;
  readonly preview: Schemas["PairingPreview"];
}

function CodeProblem({ error }: { readonly error: unknown }) {
  return isNotFound(error) ? (
    <ProblemBanner
      error={error}
      title="This code doesn't work"
      hint="It may be mistyped, expired or already used. Run the command again for a new one."
      replaces
    />
  ) : (
    <ProblemBanner error={error} />
  );
}

function CodeForm({ onFound }: { readonly onFound: (request: Request) => void }) {
  const [code, setCode] = useState("");
  const preview = usePreviewPairing();
  return (
    <Card>
      <CardBody className="flex flex-col gap-5">
        <div className="flex flex-col gap-1.5 [&_code]:break-normal [&_code]:wrap-anywhere">
          <p className="text-sm">Run this command on the agent’s machine.</p>
          <CopyField text={`alloco mcp setup --url ${globalThis.location.origin}`} what="Command" />
        </div>
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            const typed = code.trim();
            preview.mutate(typed, {
              onSuccess: (found) => onFound({ code: typed, preview: found }),
            });
          }}
        >
          <Field label="Code from the terminal">
            {(id) => (
              <Input
                id={id}
                className="max-w-60 font-mono tracking-widest uppercase placeholder:normal-case pointer-coarse:h-11"
                autoComplete="off"
                autoCapitalize="characters"
                autoCorrect="off"
                spellCheck={false}
                maxLength={32}
                placeholder="XXXX-XXXX"
                value={code}
                onChange={(event) => setCode(event.target.value)}
              />
            )}
          </Field>
          <CodeProblem error={preview.error} />
          <Button
            type="submit"
            variant="brand"
            className="self-start pointer-coarse:h-11"
            loading={preview.isPending}
            disabled={code.trim() === ""}
          >
            Continue
          </Button>
        </form>
      </CardBody>
    </Card>
  );
}

function Notice({ preview }: { readonly preview: Schemas["PairingPreview"] }) {
  return (
    <p className="flex items-start gap-1.5 text-xs text-pretty text-warning-foreground">
      <Icon name="alert" className="mt-0.5 size-3.5 shrink-0" />
      <span>
        Requested <Time at={preview.requestedAt} />
        {preview.address === null ? null : ` from ${preview.address}`}. Only approve a setup you
        started. The requesting agent will receive this token.
      </span>
    </p>
  );
}

function ApproveDialog({
  org,
  request: { code, preview },
  onApproved,
  onClose,
}: {
  readonly org: string | null;
  readonly request: Request;
  readonly onApproved: (token: Schemas["AgentToken"]) => void;
  readonly onClose: () => void;
}) {
  const { directory, start } = useNewToken(org, preview.name);
  const approve = useApprovePairing();
  const deny = useDenyPairing();
  const title = `Connect ${preview.name}?`;
  // The form keeps the scope it opens with, so it waits for the organisations.
  if (directory.rolesLoading) {
    return (
      <Dialog open side="wide" onClose={onClose} title={title}>
        <p className="text-sm text-muted-foreground">Loading permissions…</p>
      </Dialog>
    );
  }
  return (
    <TokenForm
      token={null}
      asked={{
        title,
        notice: <Notice preview={preview} />,
        onDeny: () => deny.mutate(code, { onSuccess: onClose }),
      }}
      start={start}
      directory={directory}
      pending={approve.isPending || deny.isPending}
      error={approve.error ?? deny.error}
      onSubmit={({ name, grants, expiresAt }) =>
        approve.mutate(
          {
            code,
            token: { name, grants: [...grants], ...(expiresAt === null ? {} : { expiresAt }) },
          },
          { onSuccess: onApproved },
        )
      }
      onClose={onClose}
    />
  );
}

/**
 * Where `alloco mcp setup` sends its owner. The code is typed rather than carried by the link, so
 * a link alone cannot lead someone into approving another's agent.
 */
export function ConnectPage({ org }: { readonly org: string | null }) {
  const [request, setRequest] = useState<Request | null>(null);
  const [connected, setConnected] = useState<Schemas["AgentToken"] | null>(null);
  return (
    <Page
      title="Connect an agent"
      eyebrow={
        <Link
          to={paths.account}
          className="inline-flex items-center gap-1 hover:underline max-md:min-h-10"
        >
          <Icon name="chevronLeft" className="md:hidden" />
          Account
        </Link>
      }
    >
      {connected === null ? (
        <CodeForm onFound={setRequest} />
      ) : (
        <EmptyState
          icon="key"
          title={`${connected.name} is approved`}
          className="py-16"
          action={
            <Link to={paths.token(connected.id)} className="text-sm underline">
              See its token
            </Link>
          }
        >
          Return to the terminal to finish setup. There’s nothing to copy.
        </EmptyState>
      )}
      {request === null ? null : (
        <ApproveDialog
          org={org}
          request={request}
          onApproved={(token) => {
            setRequest(null);
            setConnected(token);
          }}
          onClose={() => setRequest(null)}
        />
      )}
    </Page>
  );
}
