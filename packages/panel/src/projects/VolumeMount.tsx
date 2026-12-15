import type { Schemas } from "../api/client.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { Badge } from "../ui/Badge.tsx";
import { cn } from "../ui/cn.ts";
import { CopyableValue } from "../ui/CopyButton.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/shadcn/popover.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";

type Mounter = Schemas["VolumeMounter"];

function ServerLink({ org, mount }: { readonly org: string; readonly mount: Mounter }) {
  return (
    <Tooltip content={mount.unitName} className="min-w-0">
      <Link
        to={paths.server(org, mount.unitId, "volumes")}
        className="min-w-0 truncate rounded font-medium underline-offset-4 focus-ring hover:underline max-md:py-2 @max-2xl:any-pointer-coarse:py-3.5"
      >
        {mount.unitName}
      </Link>
    </Tooltip>
  );
}

function SharedMounts({
  org,
  volume,
  current,
}: {
  readonly org: string;
  readonly volume: Schemas["Volume"];
  readonly current: Mounter;
}) {
  if (volume.mounters.length < 2) return null;
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={300}
        aria-label={`All mounts for ${volume.name}`}
        className="inline-flex h-6 min-w-6 shrink-0 items-center justify-center rounded text-muted-foreground tabular-nums focus-ring hover:text-foreground max-md:size-9"
      >
        <span className="rounded bg-muted px-1.5 py-0.5 text-2xs">
          +{volume.mounters.length - 1}
        </span>
      </PopoverTrigger>
      <PopoverContent
        aria-label={`Mounts for ${volume.name}`}
        className="max-w-(--available-width) overflow-y-auto"
      >
        <ul className="max-h-72 divide-y text-xs">
          {volume.mounters.map((listed) => {
            const mount = listed.unitId === current.unitId ? current : listed;
            return (
              <li key={mount.unitId} className="px-3 py-2">
                <div className="flex items-center justify-between gap-2">
                  <ServerLink org={org} mount={mount} />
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

export function VolumeMount({
  org,
  volume,
  mount,
  showServer,
}: {
  readonly org: string;
  readonly volume: Schemas["Volume"];
  readonly mount: Mounter | undefined;
  readonly showServer: boolean;
}) {
  if (mount === undefined)
    return <span className="flex min-h-6 items-center text-muted-foreground">Not mounted</span>;
  return (
    <div
      className={cn(
        "flex min-w-0 items-center gap-x-2 @2xl:flex-col @2xl:items-start",
        showServer && "@max-2xl:flex-wrap",
      )}
    >
      <div
        className={cn(
          "flex items-center gap-1 @2xl:h-5",
          showServer ? "max-w-full min-w-0 @2xl:w-full" : "order-last shrink-0",
        )}
      >
        {showServer ? <ServerLink org={org} mount={mount} /> : null}
        {mount.readOnly ? (
          <Badge tone="outline" size="sm">
            Read-only
          </Badge>
        ) : showServer ? null : (
          <span className="text-2xs text-muted-foreground">Read/write</span>
        )}
        <SharedMounts org={org} volume={volume} current={mount} />
      </div>
      <div
        className={cn(
          "flex max-w-full min-w-0 items-center",
          showServer && "text-muted-foreground",
        )}
      >
        <CopyableValue
          className="max-md:min-h-9 @max-2xl:any-pointer-coarse:min-h-11 @max-2xl:any-pointer-coarse:min-w-11"
          what="Mount path"
          text={mount.target}
          truncate
        />
      </div>
    </div>
  );
}
