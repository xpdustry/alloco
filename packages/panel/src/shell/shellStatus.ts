import * as Schema from "effect/Schema";
import type { Html } from "effect/ui/html";

import { Liveness } from "../api/LiveEvents.ts";
import { StatusDot, type Tone } from "../ui/Badge.ts";

/** What the sidebar, the dock and the Settings hub say about the node. */
export const ShellStatus = Schema.Struct({
  live: Liveness,
  reachable: Schema.Boolean,
  node: Schema.NullOr(Schema.String),
  version: Schema.NullOr(Schema.String),
  /** The release the node could install. */
  update: Schema.NullOr(Schema.String),
});
export type ShellStatus = typeof ShellStatus.Type;

const PRESENCES = {
  live: { tone: "ok", label: "Live" },
  reconnecting: { tone: "warn", label: "Reconnecting" },
  connecting: { tone: "busy", label: "Connecting" },
  updating: { tone: "busy", label: "Updating…" },
  offline: { tone: "danger", label: "Offline" },
} as const satisfies Readonly<
  Record<Liveness["state"], { readonly tone: Tone; readonly label: string }>
>;

export const PresenceLine = <M>(h: Html.H<M>, { live, reachable }: ShellStatus) => {
  // An announced update also explains a failed health check.
  const { tone, label } =
    reachable || live.state === "updating" ? PRESENCES[live.state] : PRESENCES.offline;
  return h.span
    .class("flex min-w-0 items-center gap-1.5 text-xs text-sidebar-foreground/70")
    .children(StatusDot(h, tone, "size-1.5 shrink-0"), h.span.class("shrink-0").children(label));
};

export const Release = <M>(h: Html.H<M>, { node, version }: ShellStatus) => [
  node === null || node === "" ? null : h.span.key("node").class("truncate").children(node),
  h.span
    .key("version")
    .class("shrink-0")
    .children(version === null || version === "" ? "alloco" : `alloco ${version}`),
];
