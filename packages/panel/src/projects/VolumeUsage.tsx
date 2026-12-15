import { Bytes } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import { refused } from "../api/problem.ts";
import type { QueryResult } from "../api/remote.ts";
import { cn } from "../ui/cn.ts";
import { DataSize } from "../ui/DataSize.tsx";
import { Bar, usageValueTone } from "../ui/Usage.tsx";

export function VolumeUsage({
  volume,
  query,
}: {
  readonly volume: Pick<Schemas["Volume"], "name" | "capBytes">;
  readonly query: QueryResult<Schemas["VolumeUsageSnapshot"]> & { readonly isFetching: boolean };
}) {
  const { name, capBytes } = volume;
  const usage = query.isError && refused(query.error) ? undefined : query.data?.usage;
  if (usage === undefined || usage.unmeasured !== undefined || query.isError) {
    const incomplete = usage?.unmeasured !== undefined;
    return (
      <div className="grid min-h-11 grid-cols-label-value items-center gap-x-2 text-xs text-muted-foreground">
        <span>
          Limit <DataSize bytes={capBytes} />
        </span>
        {incomplete || query.isError ? (
          <button
            type="button"
            className="col-start-2 row-span-2 row-start-1 min-w-11 self-stretch rounded text-right text-foreground underline underline-offset-2 focus-ring"
            aria-label={`Retry disk usage for ${name}`}
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            {query.isFetching ? "Checking…" : "Retry"}
          </button>
        ) : null}
        <span className="col-start-1">
          {incomplete ? (
            <span className="text-warning-foreground">Incomplete scan. Treated as full.</span>
          ) : query.isError && usage !== undefined ? (
            <span>
              Last measured <DataSize bytes={usage.bytesUsed} />
            </span>
          ) : query.isError ? (
            "Usage unavailable"
          ) : (
            "Checking usage…"
          )}
        </span>
      </div>
    );
  }
  return <VolumeMeter name={name} capBytes={capBytes} usage={usage} />;
}

function VolumeMeter({
  name,
  capBytes,
  usage,
}: {
  readonly name: string;
  readonly capBytes: number;
  readonly usage: Schemas["VolumeUsage"];
}) {
  const used = usage.bytesUsed;
  const part = used / capBytes;
  const free = capBytes - used;
  const atFileLimit = usage.inodesUsed >= Bytes.inodeCapOf(capBytes);
  const remaining = atFileLimit
    ? "File limit reached"
    : free === 0
      ? "Full"
      : `${Bytes.format(Math.abs(free))} ${free < 0 ? "over limit" : "free"}`;
  // In a stacked volume list the reading gets the row's width, so it leads with larger figures.
  return (
    <div className="@container min-w-0 text-xs tabular-nums">
      <div className="flex flex-col gap-1 @max-2xl/volumes:gap-y-2 @3xs:grid @3xs:grid-cols-label-value @3xs:items-baseline">
        <span className="text-muted-foreground">
          <DataSize
            bytes={used}
            className="text-foreground underline-offset-2 @max-2xl/volumes:text-base @max-2xl/volumes:font-semibold"
          />{" "}
          of <DataSize bytes={capBytes} className="underline-offset-2" />
        </span>
        <span
          role="meter"
          aria-label={`Disk used by ${name}`}
          aria-valuemin={0}
          aria-valuemax={capBytes}
          aria-valuenow={Math.min(used, capBytes)}
          aria-valuetext={`${Bytes.format(used)} of ${Bytes.format(capBytes)}, ${remaining}`}
          className="@3xs:order-last @3xs:col-span-2"
        >
          <Bar part={part} quiet className="h-1 bg-foreground/15 @max-2xl/volumes:h-1.5" />
        </span>
        <span
          className={cn(
            "text-2xs text-muted-foreground @max-2xl/volumes:text-xs @3xs:text-right",
            atFileLimit ? "text-destructive-foreground" : usageValueTone(part),
          )}
        >
          {remaining}
        </span>
      </div>
    </div>
  );
}
