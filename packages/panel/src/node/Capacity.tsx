import { Bytes } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";

import { nodeStatusQuery } from "../api/node.ts";
import { Group } from "../ui/Group.tsx";
import { Icon, type IconName } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { cores } from "../ui/Usage.tsx";

/** The node rounds what is left down to doubling steps, and answers 0 below the first of them. */
const leftOf = (amount: number | null, format: (amount: number) => string, first: number) => {
  if (amount === null) return { value: "Unknown", note: "The node cannot tell right now." };
  if (amount === 0) return { value: "Full", note: `Less than ${format(first)} left`, full: true };
  return { value: `${format(amount)}+`, note: "Still free" };
};

const mebibytes = (amount: number) => Bytes.format(amount * Bytes.MiB);
const millicores = (amount: number) => cores(amount / 1000);

function Left({
  icon,
  label,
  left,
}: {
  readonly icon: IconName;
  readonly label: string;
  readonly left: ReturnType<typeof leftOf>;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1 px-4 py-3.5 not-last:border-b @lg:not-last:border-r @lg:not-last:border-b-0">
      <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Icon name={icon} className="size-3.5" />
        {label}
      </dt>
      <dd className="flex flex-wrap items-baseline justify-between gap-x-3 @lg:flex-col">
        <span
          className={
            left.full === true
              ? "text-lg font-semibold text-warning-foreground"
              : "text-lg font-semibold tabular-nums"
          }
        >
          {left.value}
        </span>
        <span className="text-xs text-muted-foreground">{left.note}</span>
      </dd>
    </div>
  );
}

export function Capacity() {
  const snapshot = useQuery(nodeStatusQuery);
  return (
    <Group
      className="@container"
      icon="gauge"
      title="Room for more servers"
      description="CPU and memory left after the limits of every server set to run, and disk left for uploads, builds and backups."
    >
      <Loaded query={snapshot}>
        {({ status: { headroom } }) => (
          <dl className="grid @lg:grid-cols-3">
            <Left icon="cpu" label="CPU" left={leftOf(headroom.cpuMillis, millicores, 250)} />
            <Left icon="memory" label="Memory" left={leftOf(headroom.memoryMiB, mebibytes, 256)} />
            <Left icon="disk" label="Disk" left={leftOf(headroom.diskMiB, mebibytes, 1024)} />
          </dl>
        )}
      </Loaded>
    </Group>
  );
}
