import { Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import type { Html } from "effect/ui/html";

import { OperationDetail } from "../operations/OperationDetail.ts";
import { placeById, type Places } from "../operations/placeChoices.ts";
import { cn } from "../ui/cn.ts";
import { Disclosure } from "../ui/Disclosure.ts";
import { Icon } from "../ui/Icons.ts";
import { AlertDetail } from "./AlertDetail.ts";
import { type Fault, type FaultGroup, ordered, unitOf } from "./faultSummary.ts";

const isUnitId = Schema.is(Ids.UnitId);
const isProjectId = Schema.is(Ids.ProjectId);

const TONES: Readonly<Record<FaultGroup, string>> = {
  recovery: "bg-warning-surface text-warning-foreground",
  halted: "bg-destructive/15 text-destructive-foreground",
  failed: "bg-destructive/15 text-destructive-foreground",
  tokens: "bg-warning/15 text-warning",
  full: "bg-warning/15 text-warning",
  timeout: "bg-warning/15 text-warning",
};

const serverOf = ({ alert }: Fault, places: Places) => {
  const unitId = alert === null ? null : unitOf(alert);
  const known = unitId === null ? null : placeById(places, unitId);
  return known !== null && isUnitId(known.id) && isProjectId(known.project)
    ? { unitId: known.id, projectId: known.project, name: known.name }
    : null;
};

/** Faults as rows that unfold, the most severe group first. */
export const FaultList = <M>(
  h: Html.H<M>,
  options: {
    readonly faults: ReadonlyArray<Fault>;
    readonly places: Places;
    readonly opened: ReadonlyArray<string>;
    readonly onToggle: (key: string, open: boolean) => M;
  },
) =>
  h.ul
    .key("faults")
    .class("divide-y")
    .children(
      ordered(options.faults).map((fault) => {
        const open = options.opened.includes(fault.key);
        return h.li.key(fault.key).children(
          Disclosure(h, {
            key: fault.key,
            open,
            onToggle: (next) => options.onToggle(fault.key, next),
            summary: [
              h.span
                .class("flex min-w-0 items-center gap-3")
                .children(
                  h.span
                    .class(
                      cn(
                        "flex size-8 shrink-0 items-center justify-center rounded-md",
                        TONES[fault.group],
                      ),
                    )
                    .children(Icon(h, fault.icon)),
                  h.span
                    .class("flex min-w-0 flex-1 flex-col gap-px font-normal")
                    .children(
                      h.span
                        .class("wrap-anywhere")
                        .children(
                          h.span.class("font-medium").children(fault.subject),
                          ` ${fault.what}`,
                        ),
                      fault.place === null
                        ? null
                        : h.span
                            .class("truncate font-mono text-xs text-muted-foreground/70")
                            .children(fault.place),
                    ),
                ),
            ],
            children: [
              fault.alert !== null
                ? AlertDetail(h, {
                    key: fault.key,
                    props: {
                      alert: fault.alert,
                      subject: fault.subject,
                      server: serverOf(fault, options.places),
                    },
                  })
                : fault.operation !== null
                  ? h.div.class("px-4 pt-1 pb-4").children(
                      OperationDetail(h, {
                        key: fault.key,
                        props: { operationId: fault.operation.id },
                      }),
                    )
                  : null,
            ],
          }),
        );
      }),
    );
