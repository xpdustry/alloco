import { useState } from "react";

import { eyesOf, useApprovePairing, useDenyPairing, usePreviewPairing } from "../api/auth.ts";
import type { Schemas } from "../api/client.ts";
import { isNotFound } from "../api/problem.ts";
import { Link } from "../navigation/Link.tsx";
import { useMe } from "../navigation/me.ts";
import { paths } from "../navigation/router.ts";
import { metaOf } from "../navigation/routes.ts";
import { ScopeLabel } from "../navigation/SettingsNav.tsx";
import { Button } from "../ui/Button.tsx";
import { Callout } from "../ui/Callout.tsx";
import { Card, CardBody } from "../ui/Card.tsx";
import { CopyValue } from "../ui/CopyValue.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Field, Input } from "../ui/Field.tsx";
import { Page } from "../ui/Page.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Time } from "../ui/Time.tsx";
import { LoadingForm, TokenForm, useNewToken } from "./TokenDialog.tsx";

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

/**
 * What was typed of a code still to be answered, so leaving the page does not lose it. Never stored,
 * and only given back to who typed it: somebody else can sign in on the same tab.
 */
let typed = { by: "", code: "" };

const keepCode = (by: string, code: string) => {
  typed = { by, code };
};

function CodeForm({ onFound }: { readonly onFound: (request: Request) => void }) {
  const me = eyesOf(useMe());
  const [code, setCode] = useState(() => (typed.by === me ? typed.code : ""));
  const preview = usePreviewPairing();
  return (
    <Card>
      <CardBody className="flex flex-col gap-5">
        <div className="flex flex-col gap-1.5 [&_code]:break-normal [&_code]:wrap-anywhere">
          <p className="text-sm">Run this command on the agent’s machine.</p>
          <CopyValue
            text={`alloco mcp setup --url ${globalThis.location.origin}`}
            what="Command"
            long="frame"
          />
        </div>
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            const asked = code.trim();
            preview.mutate(asked, {
              onSuccess: (found) => onFound({ code: asked, preview: found }),
            });
          }}
        >
          <Field label="Code from the terminal">
            {(id) => (
              <Input
                id={id}
                className="max-w-60 font-mono tracking-widest uppercase placeholder:normal-case phone:max-w-none"
                autoComplete="off"
                autoCapitalize="characters"
                autoCorrect="off"
                spellCheck={false}
                maxLength={32}
                placeholder="XXXX-XXXX"
                value={code}
                onChange={(event) => {
                  setCode(event.target.value);
                  keepCode(me, event.target.value);
                }}
              />
            )}
          </Field>
          <CodeProblem error={preview.error} />
          <Button
            type="submit"
            variant="brand"
            className="self-start"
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
    <Callout inline tone="warning">
      Requested <Time at={preview.requestedAt} />
      {preview.address === null ? null : ` from ${preview.address}`}. Only approve a setup you
      started. The requesting agent will receive this token.
    </Callout>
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
  const { directory, start, loaded } = useNewToken(org, preview.name);
  const approve = useApprovePairing();
  const deny = useDenyPairing();
  const title = `Connect ${preview.name}?`;
  if (!loaded) return <LoadingForm title={title} onClose={onClose} />;
  return (
    <TokenForm
      token={null}
      asked={{
        title,
        notice: <Notice preview={preview} />,
        onDeny: () =>
          deny.mutate(code, {
            onSuccess: () => {
              keepCode("", "");
              onClose();
            },
          }),
      }}
      start={start}
      directory={directory}
      pending={approve.isPending || deny.isPending}
      error={approve.error ?? deny.error}
      onSubmit={({ name, grants, expiresAt }) =>
        approve.mutate(
          {
            code,
            token: { name, grants: [...grants], expiresAt },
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
  const { username } = useMe().person;
  const [request, setRequest] = useState<Request | null>(null);
  const [connected, setConnected] = useState<Schemas["AgentToken"] | null>(null);
  return (
    <Page
      title="Connect an agent"
      scope="you"
      eyebrow={<ScopeLabel scope="you" name={username} />}
      up={metaOf({ page: "connect" }).parent}
      width="form"
      phone={{ meta: "Account" }}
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
            keepCode("", "");
            setRequest(null);
            setConnected(token);
          }}
          onClose={() => setRequest(null)}
        />
      )}
    </Page>
  );
}
