import type { Schemas } from "../api/client.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { Badge } from "../ui/Badge.tsx";
import { cn } from "../ui/cn.ts";
import { CopyableValue } from "../ui/CopyButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/shadcn/popover.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";

type Mounter = Schemas["VolumeMounter"];

function ServerLink({
  org,
  mount,
  detail = false,
}: {
  readonly org: string;
  readonly mount: Mounter;
  readonly detail?: boolean;
}) {
  const link = (
    <Link
      to={paths.server(org, mount.unitId, "volumes")}
      className={cn(
        "min-w-0 rounded font-medium underline-offset-4 focus-ring hover:underline",
        detail
          ? "wrap-anywhere pointer-coarse:py-3.5"
          : "touch-pad truncate pointer-coarse:min-w-11",
      )}
    >
      {mount.unitName}
    </Link>
  );
  return detail ? (
    link
  ) : (
    <Tooltip content={mount.unitName} className="min-w-0">
      {link}
    </Tooltip>
  );
}

function OtherMounts({
  org,
  volume,
  current,
}: {
  readonly org: string;
  readonly volume: Schemas["Volume"];
  readonly current: Mounter;
}) {
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={300}
        aria-label={`All mounts for ${volume.name}`}
        className="inline-flex h-5 min-w-6 shrink-0 items-center justify-center rounded focus-ring hover:text-foreground"
      >
        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground tabular-nums">
          +{volume.mounters.length - 1}
        </span>
      </PopoverTrigger>
      <PopoverContent
        aria-label={`Mounts for ${volume.name}`}
        className="max-w-(--available-width) overflow-y-auto"
      >
        <p className="border-b px-3 py-2 font-mono text-xs font-medium wrap-anywhere">
          {volume.name}
        </p>
        <ul className="max-h-72 divide-y text-xs">
          {volume.mounters.map((listed) => {
            const mount = listed.unitId === current.unitId ? current : listed;
            return (
              <li key={mount.unitId} className="px-3 py-2">
                <div className="flex items-center justify-between gap-2">
                  <ServerLink org={org} mount={mount} detail />
                  <span className="shrink-0 text-muted-foreground">
                    {mount.readOnly ? "Read-only" : "Read/write"}
                  </span>
                </div>
                <CopyableValue what="Mount path" text={mount.target} />
              </li>
            );
          })}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

function MountValue({
  label,
  value,
  readOnly,
}: {
  readonly label: "Mounted on" | "Mount path";
  readonly value: string;
  readonly readOnly: boolean;
}) {
  const path = label === "Mount path";
  return (
    <CopyableValue
      what={path ? "Mount path" : "Server name"}
      text={value}
      hint={false}
      // The whole row copies, so it grows to 44 px on any touchscreen.
      className="grid min-h-8 w-full px-2 font-sans text-sm pointer-coarse:min-h-11"
      shown={
        <span className="grid grid-cols-volume-detail items-center gap-3">
          <span className="text-muted-foreground">{label}</span>
          <span className="flex items-center gap-2">
            <span className={cn("truncate", path ? "font-mono text-xs" : "font-medium")}>
              {value}
            </span>
            {readOnly ? (
              <>
                <Icon name="lock" className="size-3.5 text-muted-foreground" />
                <span className="sr-only">Read-only</span>
              </>
            ) : null}
          </span>
        </span>
      }
    />
  );
}

export function VolumeMount({
  org,
  volume,
  mount,
  showServer,
  compact,
}: {
  readonly org: string;
  readonly volume: Schemas["Volume"];
  readonly mount: Mounter | undefined;
  readonly showServer: boolean;
  readonly compact: boolean;
}) {
  if (mount === undefined)
    return (
      <span className="flex min-h-6 items-center gap-2 whitespace-nowrap text-muted-foreground @max-2xl:min-h-11 @max-2xl:px-2 @max-2xl:text-sm">
        Not mounted
      </span>
    );
  if (compact) {
    // Lead with the search match or the server's own configured mount.
    const mounts = [mount, ...volume.mounters.filter((other) => other.unitId !== mount.unitId)];
    const named = showServer || mounts.length > 1;
    return (
      <div className="divide-y">
        {mounts.map((item) => (
          <div key={item.unitId}>
            {named ? (
              <MountValue label="Mounted on" value={item.unitName} readOnly={item.readOnly} />
            ) : null}
            <MountValue label="Mount path" value={item.target} readOnly={!named && item.readOnly} />
          </div>
        ))}
      </div>
    );
  }
  return (
    // On a touchscreen the server and the path each answer across 44px, so they need the room.
    <div className="flex min-w-0 flex-col items-start pointer-coarse:gap-5.5 pointer-coarse:py-2.5">
      <div className="flex h-5 w-full min-w-0 items-center gap-1">
        {showServer ? <ServerLink org={org} mount={mount} /> : null}
        {mount.readOnly ? (
          <Badge tone="outline" size="sm">
            Read-only
          </Badge>
        ) : showServer ? null : (
          <span className="text-2xs text-muted-foreground">Read/write</span>
        )}
        {volume.mounters.length < 2 ? null : (
          <OtherMounts org={org} volume={volume} current={mount} />
        )}
      </div>
      <div
        className={cn(
          "flex max-w-full min-w-0 items-center",
          showServer ? "text-muted-foreground" : "-order-1",
        )}
      >
        <CopyableValue what="Mount path" text={mount.target} truncate />
      </div>
    </div>
  );
}
