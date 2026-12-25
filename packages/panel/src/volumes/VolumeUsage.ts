import { Bytes, type Runtime } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import type { Html } from "effect/ui/html";
import { Meter } from "effect/ui/kit";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { PlainButton } from "../ui/Button.ts";
import { cn } from "../ui/cn.ts";

export type UsageRead = AsyncResult.AsyncResult<{ readonly usage: Runtime.VolumeUsage }, unknown>;

const barTone = (part: number) => {
  if (part >= 0.95) return "bg-destructive";
  return part >= 0.8 ? "bg-warning" : "bg-foreground/60";
};

const wordsTone = (part: number) => {
  if (part >= 0.95) return "text-destructive-foreground";
  return part >= 0.8 ? "text-warning-foreground" : "";
};

const remainingWords = (free: number, atFileLimit: boolean) => {
  if (atFileLimit) return "File limit reached";
  if (free === 0) return "Full";
  return `${Bytes.format(Math.abs(free))} ${free < 0 ? "over limit" : "free"}`;
};

const unreadWords = (failed: boolean, usage: Pick<Runtime.VolumeUsage, "bytesUsed"> | null) => {
  if (!failed) return "Checking usage…";
  return usage === null ? "Usage unavailable" : `Last measured ${Bytes.format(usage.bytesUsed)}`;
};

const Unmeasured = <M>(
  h: Html.H<M>,
  options: {
    readonly name: string;
    readonly limit: string;
    readonly words: string;
    readonly incomplete: boolean;
    readonly waiting: boolean;
    readonly onRetry: M | null;
  },
) =>
  h.div
    .class("grid min-h-11 grid-cols-label-value items-center gap-x-2 text-xs text-muted-foreground")
    .children(
      h.span.children(`Limit ${options.limit}`),
      options.onRetry === null
        ? null
        : PlainButton(h)
            .class(
              "col-start-2 row-span-2 row-start-1 min-w-11 self-stretch rounded text-right text-foreground underline underline-offset-2 focus-ring",
            )
            .attrs({
              "aria-label": `Retry disk usage for ${options.name}`,
              disabled: options.waiting ? "" : undefined,
            })
            .on("click", options.onRetry)
            .children(options.waiting ? "Checking…" : "Retry"),
      h.span
        .class("col-start-1", options.incomplete && "text-warning-foreground")
        .children(options.words),
    );

export const VolumeUsage = <M>(
  h: Html.H<M>,
  options: {
    readonly volume: Pick<Runtime.Volume, "id" | "name" | "capBytes">;
    readonly read: UsageRead;
    /** Null where the usage is only read, not asked for. */
    readonly onRetry: M | null;
  },
) => {
  const { volume, read } = options;
  const { name, capBytes } = volume;
  const usage = retainedQueryValue(read)?.usage ?? null;
  const limit = Bytes.format(capBytes);
  const failed = AsyncResult.isFailure(read);
  const incomplete = usage !== null && usage.unmeasured !== undefined;
  if (usage === null || incomplete || failed)
    return Unmeasured(h, {
      name,
      limit,
      words: incomplete ? "Incomplete scan. Treated as full." : unreadWords(failed, usage),
      incomplete,
      waiting: read.waiting,
      onRetry: incomplete || failed ? options.onRetry : null,
    });
  const used = usage.bytesUsed;
  const part = used / capBytes;
  const atFileLimit = usage.inodesUsed >= Bytes.inodeCapOf(capBytes);
  const remaining = remainingWords(capBytes - used, atFileLimit);
  return h.div.class("@container min-w-0 text-xs tabular-nums").children(
    Meter(h, {
      key: `${volume.id}-usage`,
      props: {
        value: Math.min(used, capBytes),
        max: capBytes,
        valueText: `${Bytes.format(used)} of ${limit}, ${remaining}`,
      },
      view: (meter) =>
        h.div
          .class(
            "flex flex-col gap-1 @max-2xl/volumes:gap-y-2 @3xs:grid @3xs:grid-cols-label-value @3xs:items-baseline",
          )
          .children(
            h.span
              .class("text-muted-foreground")
              .children(
                h.span
                  .class(
                    "text-foreground @max-2xl/volumes:text-base @max-2xl/volumes:font-semibold",
                  )
                  .children(Bytes.format(used)),
                ` of ${limit}`,
              ),
            meter
              .root(h.div.class("@3xs:order-last @3xs:col-span-2"))
              .attr("aria-label", `Disk used by ${name}`)
              .children(
                meter
                  .track(
                    h.div.class(
                      "h-1 overflow-hidden rounded-full bg-foreground/15 @max-2xl/volumes:h-1.5",
                    ),
                  )
                  .children(meter.indicator(h.div.class(cn("block rounded-full", barTone(part))))),
              ),
            h.span
              .class(
                "text-2xs text-muted-foreground @max-2xl/volumes:text-xs @3xs:text-right",
                atFileLimit ? "text-destructive-foreground" : wordsTone(part),
              )
              .children(remaining),
          ),
    }),
  );
};
