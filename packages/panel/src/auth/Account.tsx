import type { Schemas } from "../api/client.ts";
import { Badge } from "../ui/Badge.tsx";
import { Card, CardBody, Detail } from "../ui/Card.tsx";
import { CopyableId } from "../ui/CopyButton.tsx";
import { Page } from "../ui/Page.tsx";
import { Sessions } from "./Sessions.tsx";
import { Tokens } from "./Tokens.tsx";

export function Account({ me, org }: { readonly me: Schemas["Me"]; readonly org: string | null }) {
  return (
    <Page title="Account" description="Manage your active sessions and agent tokens.">
      <Card>
        <CardBody>
          <dl className="grid gap-4 sm:grid-cols-3">
            <Detail label="Username">{me.person.username}</Detail>
            <Detail label="Person ID">
              <CopyableId id={me.person.id} what="Person ID" />
            </Detail>
            <Detail label="Node role">
              {me.person.nodeAdmin ? <Badge tone="info">Node admin</Badge> : "Member"}
            </Detail>
          </dl>
        </CardBody>
      </Card>
      <Sessions />
      <Tokens org={org} />
    </Page>
  );
}
