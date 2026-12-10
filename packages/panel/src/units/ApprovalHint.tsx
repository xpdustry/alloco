import { useQuery } from "@tanstack/react-query";

import { useCapability } from "../api/capabilities.ts";
import { orgDomainVerificationQuery } from "../api/network.ts";
import { approvalHint } from "../org/approvedDomains.ts";
import { Alert, AlertDescription } from "../ui/reui/alert.tsx";

/** Says, while a claim is typed, that the node will verify `hostname` at once for `org`. */
export function ApprovalHint({
  org,
  hostname,
}: {
  readonly org: string | undefined;
  readonly hostname: string;
}) {
  const scope = org === undefined ? null : `org:${org}`;
  const read = useCapability(
    scope === null ? null : { action: "network.read", targets: { scope } },
  );
  const verification = useQuery({
    ...orgDomainVerificationQuery(org ?? ""),
    enabled: read.allowed,
  });
  const hint = approvalHint(verification.data?.approvedDomains, hostname);
  return hint === null ? null : (
    <Alert variant="success" role="status">
      <AlertDescription>{hint}</AlertDescription>
    </Alert>
  );
}
