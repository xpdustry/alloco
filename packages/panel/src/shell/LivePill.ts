import * as DateTime from "effect/DateTime";
import type { Html } from "effect/ui/html";

import type { Liveness } from "../api/LiveEvents.ts";
import { StatusDot } from "../ui/Badge.ts";
import { cn } from "../ui/cn.ts";
import { Hint } from "../ui/Hint.ts";

const LIVENESS_LABELS = {
  connecting: "Connecting",
  reconnecting: "Reconnecting",
  updating: "Updating…",
  offline: "Offline",
} as const satisfies Record<Exclude<Liveness["state"], "live">, string>;

const detailOf = ({ state, since }: Liveness) => {
  if (state === "updating")
    return "Alloco is updating. This page reconnects, and reloads if the panel changed, on its own.";
  return since === null
    ? null
    : `Disconnected at ${DateTime.formatLocal(DateTime.makeUnsafe(since), { locale: "en-GB", timeStyle: "short" })}`;
};

/** The first connection of a page needs no notice. */
export const isCut = ({ state, since }: Liveness) =>
  state !== "live" && !(state === "connecting" && since === null);

export const LivePill = <M>(h: Html.H<M>, live: Liveness) => {
  const { state } = live;
  if (state === "live" || !isCut(live)) return null;
  const updating = state === "updating";
  return h.span
    .key("live")
    .class("flex min-w-0 shrink phone:w-full phone:shrink-0")
    .attr("data-live", state)
    .children(
      Hint(h, {
        key: "detail",
        props: {
          text: detailOf(live),
          side: "bottom",
          attrs: { role: "status" },
          look: cn(
            "flex min-w-0 shrink animate-in items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs whitespace-nowrap focus-ring duration-300 fill-mode-both fade-in motion-reduce:duration-0 phone:w-full phone:justify-center phone:rounded-none phone:border-x-0 phone:border-t-0",
            updating
              ? "border-info-border bg-info-surface text-info-foreground"
              : "border-warning-border bg-warning-surface text-warning-foreground desk:delay-1000",
          ),
        },
        onEmit: { Pressed: () => undefined },
        slots: {
          content: [
            StatusDot(
              h,
              updating ? "busy" : state === "offline" ? "danger" : "warn",
              "size-1.5 shrink-0",
            ),
            h.span.class("truncate").children(LIVENESS_LABELS[state]),
          ],
        },
      }),
    );
};
