import { Ids, Runtime } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Html } from "effect/ui/html";

import { paths } from "../navigation/routes.ts";
import { Badge } from "../ui/Badge.ts";
import { PlainButton } from "../ui/Button.ts";
import { cn } from "../ui/cn.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { Icon } from "../ui/Icons.ts";
import { INFO_POPUP, INFO_POSITIONER, InfoPopover } from "../ui/InfoPopover.ts";
import { Link } from "../ui/Link.ts";

type Mounter = Runtime.Volume["mounters"][number];

const ServerLink = <M>(h: Html.H<M>, orgId: Ids.OrgId, mount: Mounter, detail: boolean) =>
  Link(h, paths.server(mount.unitId, "volumes", orgId))
    .class(
      cn(
        "min-w-0 rounded font-medium underline-offset-4 focus-ring hover:underline",
        detail
          ? "wrap-anywhere pointer-coarse:py-3.5"
          : "touch-pad truncate pointer-coarse:min-w-11",
      ),
    )
    .children(mount.unitName);

const MountPath = <M>(h: Html.H<M>, mount: Mounter) =>
  CopyValue(h, {
    key: `${mount.unitId}-path`,
    props: { what: "Mount path", text: mount.target, long: "unfold" },
  });

const OtherMounts = Html.component({
  name: "OtherMounts",
  props: Schema.Struct({ orgId: Ids.OrgId, volume: Runtime.Volume }),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const { orgId, volume } = h.props;
    return InfoPopover(h, {
      key: "mounts",
      props: { align: "start" },
      view: (popover) =>
        h.span.class("contents").children(
          popover
            .trigger({
              element: PlainButton(h).class(
                "touch-target relative inline-flex h-5 min-w-6 shrink-0 items-center justify-center rounded focus-ring hover:text-foreground",
              ),
            })
            .attrs({ "aria-label": `All mounts for ${volume.name}` })
            .children(
              h.span
                .class(
                  "shrink-0 rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground tabular-nums",
                )
                .children(`+${volume.mounters.length - 1}`),
            ),
          popover.portal(h.div)?.children(
            popover.positioner(h.div.class(INFO_POSITIONER)).children(
              popover
                .popup(h.div.class(INFO_POPUP.panel, "px-0 py-0"))
                .attr("aria-label", `Mounts for ${volume.name}`)
                .children(
                  h.p
                    .class("border-b px-3 py-2 font-mono text-xs font-medium wrap-anywhere")
                    .children(volume.name),
                  h.ul.class("max-h-72 divide-y text-xs").children(
                    volume.mounters.map((mount) =>
                      h.li
                        .key(mount.unitId)
                        .class("px-3 py-2")
                        .children(
                          h.div
                            .class("flex items-center justify-between gap-2")
                            .children(
                              ServerLink(h, orgId, mount, true),
                              h.span
                                .class("shrink-0 text-muted-foreground")
                                .children(mount.readOnly ? "Read-only" : "Read/write"),
                            ),
                          MountPath(h, mount),
                        ),
                    ),
                  ),
                ),
            ),
          ),
        ),
    });
  },
});

const MountValue = <M>(
  h: Html.H<M>,
  options: {
    readonly label: "Mounted on" | "Mount path";
    readonly mount: Mounter;
    readonly readOnly: boolean;
  },
) => {
  const isPath = options.label === "Mount path";
  return h.div
    .class(
      "grid min-h-8 grid-cols-volume-detail items-center gap-3 px-2 text-sm pointer-coarse:min-h-11",
    )
    .children(
      h.span.class("text-muted-foreground").children(options.label),
      h.span.class("flex min-w-0 items-center gap-2").children(
        isPath
          ? MountPath(h, options.mount)
          : CopyValue(h, {
              key: `${options.mount.unitId}-server`,
              props: { what: "Server name", text: options.mount.unitName, long: "unfold" },
            }),
        options.readOnly ? Icon(h, "lock", "size-3.5 text-muted-foreground") : null,
        options.readOnly ? h.span.class("sr-only").children("Read-only") : null,
      ),
    );
};

export const VolumeMount = <M>(
  h: Html.H<M>,
  options: {
    readonly orgId: Ids.OrgId;
    readonly volume: Runtime.Volume;
    readonly mount: Mounter | undefined;
    readonly showServer: boolean;
    readonly compact: boolean;
  },
) => {
  const { orgId, volume, mount, showServer, compact } = options;
  if (mount === undefined)
    return h.span
      .class(
        "flex min-h-6 items-center gap-2 whitespace-nowrap text-muted-foreground @max-2xl/group:min-h-11 @max-2xl/group:px-2 @max-2xl/group:text-sm",
      )
      .children("Not mounted");
  if (compact) {
    const mounts = [mount, ...volume.mounters.filter(({ unitId }) => unitId !== mount.unitId)];
    const named = showServer || mounts.length > 1;
    return h.div.class("divide-y").children(
      mounts.map((item) =>
        h.div.key(item.unitId).children(
          named
            ? MountValue(h, { label: "Mounted on", mount: item, readOnly: item.readOnly })
            : null,
          MountValue(h, {
            label: "Mount path",
            mount: item,
            readOnly: !named && item.readOnly,
          }),
        ),
      ),
    );
  }
  return h.div
    .class("flex min-w-0 flex-col items-start pointer-coarse:gap-5.5 pointer-coarse:py-2.5")
    .children(
      h.div
        .class("flex h-5 w-full min-w-0 items-center gap-1")
        .children(
          showServer ? ServerLink(h, orgId, mount, false) : null,
          mount.readOnly
            ? Badge(h, { variant: "outline", size: "sm" }).children("Read-only")
            : showServer
              ? null
              : h.span.class("text-2xs text-muted-foreground").children("Read/write"),
          volume.mounters.length < 2
            ? null
            : OtherMounts(h, { key: `${volume.id}-mounts`, props: { orgId, volume } }),
        ),
      h.div
        .class(
          "flex max-w-full min-w-0 items-center",
          showServer ? "text-muted-foreground" : "-order-1",
        )
        .children(MountPath(h, mount)),
    );
};
