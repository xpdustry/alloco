import { Backups, Ids, Runtime } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { GetVolumeUsage } from "../api/sharedQueries.ts";
import { VolumeMenu } from "../backups/VolumeMenu.ts";
import { VolumePolicyPicker } from "../backups/VolumePolicyPicker.ts";
import { PlainButton } from "../ui/Button.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { Folding } from "../ui/Fold.ts";
import { Icon } from "../ui/Icons.ts";
import { MenuEntry } from "../ui/Menu.ts";
import { VolumeMount } from "./VolumeMount.ts";
import { VolumeUsage } from "./VolumeUsage.ts";

const VolumeRowEvents = UiSchema.TaggedEnum({
  Picked: { value: Schema.String },
  ClickedRetry: {},
});

const VolumeRowMessage = UiSchema.TaggedEnum({
  Toggled: { open: Schema.Boolean },
  Picked: { value: Schema.String },
  ClickedRetry: {},
});

export const VolumeRow = Html.component({
  name: "VolumeRow",
  props: Schema.Struct({
    orgId: Ids.OrgId,
    volume: Runtime.Volume,
    mount: Schema.NullOr(Runtime.VolumeMounter),
    showServer: Schema.Boolean,
    compact: Schema.Boolean,
    policies: Schema.NullOr(Schema.Array(Backups.BackupPolicy)),
    policiesFailed: Schema.Boolean,
    maySchedule: Schema.Boolean,
    extra: Schema.Array(MenuEntry),
  }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: VolumeRowMessage,
  events: VolumeRowEvents,
  queries: {
    usage: {
      query: GetVolumeUsage,
      args: ({ props }) => ({ params: { volumeId: props.volume.id } }),
    },
  },
}).make({
  init: () => ({ open: false }),
  update: {
    Toggled: ($, { open }) => $.set({ open }),
    Picked: ($, { value }) => $.emit(VolumeRowEvents.Picked({ value })),
    ClickedRetry: ($) => $.emit(VolumeRowEvents.ClickedRetry()),
  },
  view: (h, { open }) => {
    const { orgId, volume, mount, showServer, compact, policies } = h.props;
    const followed = policies?.find(({ id }) => id === volume.backupPolicyId);
    const scheduled =
      volume.backupPolicyId !== null &&
      (followed === undefined || Backups.schedules(followed.tiers));
    const mounts = VolumeMount(h, {
      orgId,
      volume,
      mount: mount ?? undefined,
      showServer,
      compact,
    });
    const warning =
      volume.incomplete !== undefined
        ? h.div
            .class("col-span-full min-w-0 break-words py-2 text-sm text-warning-foreground")
            .children(
              Runtime.interruptedFiles(volume),
              " Restore a backup or review with ",
              h.code.children(`alloco volume accept-files ${volume.id}`),
              ".",
            )
        : null;
    const policy = h.div
      .class(
        "grid min-w-0 grid-cols-1 items-center gap-x-3 gap-y-1 @max-2xl/group:grid-cols-volume-detail",
      )
      .children(
        compact ? h.span.class("text-sm text-muted-foreground").children("Backup policy") : null,
        VolumePolicyPicker(h, {
          key: "policy",
          props: {
            volume,
            policies,
            failed: h.props.policiesFailed,
            allowed: h.props.maySchedule,
          },
        }),
        volume.includeManagedFiles
          ? h.span
              .class("truncate text-2xs text-warning-foreground @max-2xl/group:col-start-2")
              .children("Managed files in backups")
          : null,
      );
    const usage = h.div
      .class(
        "min-w-0 @max-2xl/group:col-span-2 @max-2xl/group:grid @max-2xl/group:min-h-11 @max-2xl/group:items-center @2xl/group:col-start-3 @2xl/group:row-start-1 @max-2xl/group:[&_button]:relative @max-2xl/group:[&_button]:z-2",
      )
      .children(
        VolumeUsage(h, {
          volume,
          read: h.queries.usage,
          onRetry: VolumeRowMessage.ClickedRetry(),
        }),
      );
    const menu = h.div
      .class(
        "flex justify-end @max-2xl/group:relative @max-2xl/group:z-2 @max-2xl/group:col-start-2 @max-2xl/group:row-start-1",
      )
      .children(
        VolumeMenu(h, {
          key: "menu",
          props: { volume, extra: h.props.extra, copiesName: compact },
          onEmit: { Picked: ({ value }) => VolumeRowMessage.Picked({ value }) },
        }),
      );
    const row = (item: Html.H<typeof VolumeRowMessage.Type>["div"]) =>
      item.class(
        "grid min-w-0 grid-cols-volume-phone items-center gap-x-3 px-4 pt-1 pb-3 text-xs @max-2xl/group:relative @max-2xl/group:isolate @max-2xl/group:select-none @2xl/group:min-h-14 @2xl/group:grid-cols-volume @2xl/group:py-1.5 @2xl/group:transition-colors @2xl/group:hover:bg-accent/30 @4xl/group:gap-x-5",
      );
    if (!compact)
      return row(h.div).children(
        CopyValue(h, {
          key: "name",
          props: { what: "Volume name", text: volume.name, long: "unfold" },
        }),
        usage,
        h.div.class("min-w-0").children(mounts),
        policy,
        menu,
        warning,
      );
    return Folding(h, {
      key: "details",
      open,
      onToggle: (next) => VolumeRowMessage.Toggled({ open: next }),
      view: (fold) =>
        fold.root(row(h.div)).children(
          fold
            .trigger(
              PlainButton(h).class(
                "group flex min-h-12 min-w-0 cursor-pointer items-center gap-2 text-left outline-none after:absolute after:inset-0 after:z-1 hover:after:bg-foreground/4 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset",
              ),
            )
            .attrs({
              "aria-label": `Details for ${volume.name}`,
              "aria-describedby": scheduled ? h.id("scheduled") : undefined,
            })
            .children(
              Icon(h, "storage", "text-muted-foreground"),
              h.span
                .class("relative z-2 truncate font-mono text-sm font-semibold")
                .children(volume.name),
              scheduled
                ? h.span
                    .id(h.id("scheduled"))
                    .class("relative z-2")
                    .attrs({ role: "img", "aria-label": "Backups scheduled" })
                    .children(Icon(h, "calendarClock", "text-brand"))
                : null,
              Icon(
                h,
                "chevronDown",
                "ml-auto text-muted-foreground transition-transform duration-200 ease-panel group-data-[panel-open]:rotate-180 motion-reduce:transition-none",
              ),
            ),
          usage,
          warning,
          h.div
            .class(
              "pointer-events-none z-2 col-span-2 -mx-4 min-w-0 [&_[role=combobox]]:pointer-events-auto [&_button]:pointer-events-auto",
            )
            .children(
              fold
                .panel(h.div.attr("data-slot", "disclosure-panel"))
                ?.children(
                  h.div
                    .class("grid gap-2 px-4 pt-2 pb-1")
                    .children(h.div.class("-mx-2 min-w-0").children(mounts), policy),
                ),
            ),
          menu,
        ),
    });
  },
});
