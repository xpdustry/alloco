import { Bytes } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";

import { nodeStatusQuery } from "../api/node.ts";
import { Detail } from "../ui/Card.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Time } from "../ui/Time.tsx";
import { cores } from "../ui/Usage.tsx";

/** The API floors to powers of two. Zero means below the first step, not necessarily full. */
const size = (mib: number | null, first: number) => {
  if (mib === null) return "Unknown";
  return (mib === 0 ? "< " : "≥ ") + Bytes.format((mib || first) * Bytes.MiB);
};

const cpu = (millis: number | null) => {
  if (millis === null) return "Unknown";
  return millis === 0 ? "< 0.25 cores" : `≥ ${cores(millis / 1000)}`;
};

export function Capacity() {
  const snapshot = useQuery(nodeStatusQuery);
  return (
    <Loaded query={snapshot} className="m-4">
      {({ status: { headroom, observedAt } }) => (
        <div className="space-y-2 border-b px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-medium">Unreserved capacity</h2>
            <span className="text-xs text-muted-foreground">
              <Time at={observedAt} />
            </span>
          </div>
          <dl className="grid grid-cols-3 gap-x-2">
            <Detail label="CPU">{cpu(headroom.cpuMillis)}</Detail>
            <Detail label="Memory">{size(headroom.memoryMiB, 256)}</Detail>
            <Detail label="Disk">{size(headroom.diskMiB, 1024)}</Detail>
          </dl>
          <p className="text-xs text-muted-foreground">
            CPU and memory estimates subtract the limits of servers set to run, regardless of
            current use. Disk shows room for builds, uploads and backups.
          </p>
        </div>
      )}
    </Loaded>
  );
}
