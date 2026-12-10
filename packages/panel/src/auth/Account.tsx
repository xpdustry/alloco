import type { Schemas } from "../api/client.ts";
import { categoriesOf, LEVEL_LABELS, NODE_HOME } from "../org/grid.ts";
import { Badge } from "../ui/Badge.tsx";
import { Card, CardBody, Detail } from "../ui/Card.tsx";
import { CopyableId } from "../ui/CopyButton.tsx";
import { Page } from "../ui/Page.tsx";
import { Sessions } from "./Sessions.tsx";
import { Tokens } from "./Tokens.tsx";

/** What the person holds on the whole node, category by category. */
function NodeLevels({ levels }: { readonly levels: Schemas["Levels"] }) {
  const held = categoriesOf(NODE_HOME).filter((category) => levels[category.id] !== "none");
  if (held.length === 0) return <span className="text-muted-foreground">None</span>;
  return (
    <span className="flex flex-wrap gap-1">
      {held.map((category) => (
        <Badge key={category.id} tone="outline">
          {category.label} {LEVEL_LABELS[levels[category.id]].toLowerCase()}
        </Badge>
      ))}
    </span>
  );
}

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
            <Detail label="On the whole node">
              <NodeLevels levels={me.node} />
            </Detail>
          </dl>
        </CardBody>
      </Card>
      <Sessions />
      <Tokens org={org} />
    </Page>
  );
}
