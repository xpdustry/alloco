import { useQuery } from "@tanstack/react-query";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { dataOf, type RemoteData, remoteOf } from "../api/remote.ts";
import { useEdit } from "../api/seen.ts";
import { policiesQuery, useSetBackupPolicy } from "../api/storage.ts";
import { Select } from "../ui/Field.tsx";
import { denialOf } from "../ui/GatedButton.tsx";
import type { Options } from "../ui/options.ts";
import { Tooltip } from "../ui/Tooltip.tsx";

/** Uses "" to represent no policy (Base UI does not accept null), and preserves the current policy label while policies load. */
const optionsOf = (
  policies: RemoteData<Schemas["BackupPolicyList"]["policies"]>,
  current: string | null,
): Options => {
  const known = dataOf(policies);
  const kept =
    current === null
      ? []
      : [{ value: current, label: policies.state === "failed" ? "Current policy" : "Loading…" }];
  return [
    { value: "", label: "No schedule" },
    ...(known === undefined
      ? kept
      : known.map((policy) => ({ value: policy.id, label: policy.name }))),
  ];
};

export function PolicyPicker({
  org,
  volume,
}: {
  readonly org: string;
  readonly volume: Schemas["Volume"];
}) {
  const gate = useCapability({ action: "volume.setBackupPolicy", targets: { volume: volume.id } });
  const save = useSetBackupPolicy();
  const policies = remoteOf(useQuery(policiesQuery(org)), (data) => data.policies);
  // Follows the live volume directly; this picker never pins a local draft.
  const shown = useEdit(volume, (base) => base.backupPolicyId);
  const options = optionsOf(policies, shown.value);
  const unread = policies.state === "failed" ? "Could not load the backup policies." : null;
  return (
    <Tooltip content={unread ?? denialOf(gate)} className="w-full min-w-0">
      <Select
        aria-label={`Backup policy for ${volume.name}`}
        className="touch-target h-8 text-sm max-md:h-10 @2xl/volumes:text-xs"
        value={shown.value ?? ""}
        disabled={!gate.allowed || save.isPending || dataOf(policies) === undefined}
        options={options}
        onValueChange={(next) =>
          save.mutate({
            volume: volume.id,
            policy: next === "" ? null : next,
            revision: shown.revision,
          })
        }
      />
    </Tooltip>
  );
}
