import type { Catalog, Ids, Runtime } from "@alloco/contract";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import type { Gate } from "../account/shared/accessGates.ts";
import {
  ConsolePreview,
  PHONE_PREVIEW,
  PhoneConsolePreview,
  PreviewPlaceholder,
} from "../console/ConsolePanel.ts";
import { paths } from "../navigation/routes.ts";
import { cn } from "../ui/cn.ts";
import { Group } from "../ui/Group.ts";
import { GroupLink } from "../ui/GroupLink.ts";
import { SelectField } from "../ui/SelectField.ts";
import { SourceCard } from "../unit-sections/SourceCard.ts";
import { consoleOf } from "./consoleLink.ts";
import { type Range, RANGES } from "./metrics.ts";
import { QuickSections } from "./QuickSections.ts";
import { RecentActivity } from "./RecentActivity.ts";
import { ServerAlerts } from "./ServerAlerts.ts";
import { isActive, isRunning } from "./unitView.ts";
import { UsagePanel } from "./UsagePanel.ts";

const RANGE_OPTIONS = Object.values(RANGES).map(({ value, label }) => ({ value, label }));

export const Overview = <M, const S extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly unit: Catalog.Unit;
    readonly orgId: Ids.OrgId | null;
    readonly phone: boolean;
    readonly range: Range;
    readonly pinned: boolean;
    /** Whether every volume that the server mounts is within reach. */
    readonly readsMounts: boolean;
    /** The mounted volumes whose files a restore or install left unfinished. */
    readonly blocked: ReadonlyArray<Runtime.Volume>;
    /** Shown at the top on a phone, whose header has no room for it. */
    readonly subtitle: S;
    readonly power: { readonly starting: boolean; readonly locked: boolean };
    readonly gates: Readonly<
      Record<"start" | "update" | "remove" | "resize" | "runs" | "console", Gate>
    >;
    readonly readsBackups: Gate;
    readonly onPickRange: (value: string) => M;
    readonly deploying: boolean;
    readonly onStart: M;
    readonly onUndo: M;
    readonly onLog: (buildId: Ids.BuildId) => M;
    readonly onAsk: (asking: "install" | "delete") => M;
  },
) => {
  const { unit, orgId, phone, range, gates, pinned, readsBackups } = options;
  const alerts = ServerAlerts(h, {
    key: "alerts",
    props: { unit, orgId, gates, blocked: options.blocked, ...options.power },
    onEmit: {
      Started: () => options.onStart,
      Installed: () => options.onAsk("install"),
      Deleted: () => options.onAsk("delete"),
    },
  });
  const usage = UsagePanel(h, {
    key: "usage",
    props: { unit, range, flat: phone, readsMounts: options.readsMounts },
  });
  const source =
    (unit.config?.process ?? null) === null
      ? null
      : SourceCard(h, {
          key: "source",
          props: { unit, orgId, deploys: gates.update, undoing: options.deploying },
          onEmit: {
            ClickedUndo: () => options.onUndo,
            ClickedLog: ({ buildId }) => options.onLog(buildId),
          },
        });
  if (phone) {
    const { label } = consoleOf(unit);
    const { state } = gates.console;
    return h.div
      .key("overview")
      .class("@container flex min-w-0 flex-1 flex-col gap-3")
      .children(
        h.div
          .key("head")
          .class("-my-2 flex min-h-11 items-center justify-between gap-2")
          .children(
            options.subtitle,
            h.div.class("shrink-0").children(
              SelectField(h, {
                key: "range",
                props: {
                  label: "Time range",
                  options: RANGE_OPTIONS,
                  value: range,
                  look: "quiet",
                  align: "end",
                },
                onEmit: { Picked: ({ value }) => options.onPickRange(value) },
              }),
            ),
          ),
        h.div.class("flex min-w-0 flex-col gap-6").children(
          alerts,
          usage,
          isActive(unit) && pinned && (state === "allowed" || state === "checking")
            ? Group(h, {
                id: h.id("console"),
                title: label,
                icon: "terminal",
                actions: [
                  GroupLink(h, {
                    to: paths.server(unit.id, "console", orgId),
                    label: "Open",
                    about: label,
                  }),
                ],
                children: [
                  state === "checking"
                    ? h.div.class(PHONE_PREVIEW, "text-muted-foreground").children("Connecting…")
                    : PhoneConsolePreview(h, { key: "console", props: { unitId: unit.id } }),
                ],
              })
            : null,
          QuickSections(h, {
            key: "sections",
            props: {
              unit,
              orgId,
              showsBackups: readsBackups.state !== "denied",
              readsBackups: readsBackups.allowed,
              showsSettings: unit.config !== null,
            },
          }),
          source,
        ),
      );
  }
  const { state: reads } = gates.console;
  const previews = pinned && isRunning(unit) && (reads === "allowed" || reads === "checking");
  return h.div
    .key("overview")
    .class("@container flex min-w-0 flex-col gap-7")
    .children(
      alerts,
      usage,
      previews
        ? reads === "allowed"
          ? ConsolePreview(h, { key: "console", props: { unit, orgId } })
          : PreviewPlaceholder(h, unit)
        : null,
      h.div
        .key("cards")
        .class(
          cn("grid min-w-0 items-start gap-x-6 gap-y-7", source !== null && "@2xl:grid-cols-2"),
        )
        .children(
          RecentActivity(h, {
            key: "activity",
            props: { unitId: unit.id, orgId, limit: previews ? 3 : 5 },
          }),
          source,
        ),
    );
};
