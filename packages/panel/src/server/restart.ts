import type { Catalog } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { Badge } from "../ui/Badge.ts";
import { PlainButton } from "../ui/Button.ts";
import { Icon } from "../ui/Icons.ts";

type Config = NonNullable<Catalog.Unit["config"]>;
export type RestartReason = Config["pendingRestartReasons"][number];

const AREAS: Readonly<Record<RestartReason, string>> = {
  image: "image",
  process: "server settings",
  variables: "variables",
  limits_live_failed: "resource limits",
  mounts: "volume mounts",
  ports: "ports",
  files: "managed files",
  startup_memory_flags: "startup memory settings",
};

const CHANGES = "Changes on restart";

export const restartReasons = (unit: Pick<Catalog.Unit, "config">) =>
  unit.config?.pendingRestart === true ? unit.config.pendingRestartReasons : null;

export const restartLabel = (reasons: ReadonlyArray<RestartReason>) =>
  reasons.length === 1 && reasons[0] === "limits_live_failed" ? "Limits pending" : "Restart needed";

const restartAreas = (reasons: ReadonlyArray<RestartReason>) => [
  ...new Set(reasons.map((reason) => AREAS[reason])),
];

const restartHint = (reasons: ReadonlyArray<RestartReason>) =>
  reasons.includes("limits_live_failed")
    ? "You can also retry the failed limit update in Settings."
    : null;

export const RestartBadge = <M>(
  h: Html.H<M>,
  reasons: ReadonlyArray<RestartReason>,
  className?: string,
) =>
  Badge(h, { variant: "warning", ...(className === undefined ? {} : { className }) }).children(
    Icon(h, "restart", "size-3"),
    restartLabel(reasons),
  );

const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/** What a restart applies, as the parts of a dialog. */
export const restartWords = (reasons: ReadonlyArray<RestartReason>) => {
  const hint = restartHint(reasons);
  const lines = restartAreas(reasons).map(capital);
  return {
    description: lines.length === 0 ? "The next restart applies saved changes." : CHANGES,
    lines,
    label: CHANGES,
    notes: hint === null ? [] : [hint],
  };
};

export const RestartNotice = <M>(
  h: Html.H<M>,
  options: {
    readonly reasons: ReadonlyArray<RestartReason>;
    readonly phone: boolean;
    readonly onReview: M;
  },
) =>
  PlainButton(h)
    .key("restart-notice")
    .class(
      "flex shrink-0 items-center bg-warning/10 font-medium text-warning-foreground focus-ring-inset hover:bg-warning/15 active:bg-warning/20 tight:hidden",
      options.phone
        ? "-mx-(--page-gutter,0px) -mt-(--page-gutter,0px) min-h-11 w-auto gap-2 border-b px-4 text-sm"
        : "mb-(--page-tab-margin) min-h-10.5 w-full gap-1 rounded-lg border border-warning/25 px-3 text-sm pointer-coarse:min-h-11",
    )
    .attrs({ "data-screen-notice": "", "aria-haspopup": "dialog" })
    .on("click", options.onReview)
    .children(
      Icon(h, options.phone ? "power" : "restart", options.phone ? "size-4" : "size-3.5"),
      restartLabel(options.reasons),
      h.span
        .class("ml-auto inline-flex items-center gap-1 text-xs text-foreground")
        .children("Review", Icon(h, "chevronRight", "size-4 text-muted-foreground")),
    );
