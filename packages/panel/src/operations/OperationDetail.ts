import { type Access, Bytes, Ids, Runtime } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Command, type Query, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Progress, ToastProvider } from "effect/ui/kit";

import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, decisionsOf, GetOperation } from "../api/sharedQueries.ts";
import { OutputLine } from "../console/LogLines.ts";
import {
  applyLog,
  followLogLook,
  initialLog,
  keepLogLook,
  LogAction,
  LogState,
} from "../console/logState.ts";
import { StatusDot } from "../ui/Badge.ts";
import { Button, buttonLook, PlainButton } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { copiedNotice, CopyText } from "../ui/CopyValue.ts";
import { FoldPanel } from "../ui/Fold.ts";
import { Hint } from "../ui/Hint.ts";
import { Icon, Spinner } from "../ui/Icons.ts";
import { InfoPopover, INFO_POPUP, INFO_POSITIONER } from "../ui/InfoPopover.ts";
import { failureNotice, notice } from "../ui/notices.ts";
import { Problem } from "../ui/problem.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { ToolbarToggle } from "../ui/ToolbarToggle.ts";
import { checking, gatesOf } from "./accessChecks.ts";
import { CancelOperation, ReadOperationLog, RecoverOperation } from "./operationsApi.ts";
import {
  hasIssue,
  isStoppable,
  OPERATION_STATES,
  plainLog,
  recoveryNotice,
  STEP_TONES,
  stepLabel,
  stepToBlame,
} from "./operationWording.ts";
import { durationBetween, preciseTime } from "./timeWording.ts";

const Pending = Schema.Literals(["retry", "abandon", "stop"]);
type Pending = typeof Pending.Type;

const FAILURES: Readonly<Record<Pending, string>> = {
  retry: "Could not retry the operation",
  abandon: "Could not abandon the operation",
  stop: "Could not stop the operation",
};

export const OperationDetailMessage = UiSchema.TaggedEnum({
  ToggledLog: { step: Schema.Finite },
  ClickedRetryStep: {},
  ClickedAbandon: {},
  ClosedAbandon: {},
  ConfirmedAbandon: {},
  ClickedStop: {},
  SucceededRetry: {},
  SucceededAbandon: {
    state: Runtime.Operation.fields.state,
    error: Runtime.Operation.fields.error,
  },
  SucceededStop: {},
  FailedAction: { action: Pending, problem: Problem },
  ClickedReload: {},
  ActedLog: { action: LogAction },
  ClickedCopy: { output: Schema.String },
  SettledCopy: { copied: Schema.Boolean },
});
type OperationDetailMessage = typeof OperationDetailMessage.Type;

type H = Html.H<OperationDetailMessage>;

/** The node says what happened on the first line, and what to do on the rest. */
const linesOf = (error: string) => {
  const [what = "", ...rest] = error.split("\n").filter((line) => line.trim() !== "");
  return { what, rest };
};

const problemWith = (error: string): Problem => ({
  title: linesOf(error).what,
  detail: linesOf(error).rest.join(" ") || null,
  requestId: null,
  status: null,
});

export const OperationProgressBar = <M>(
  h: Html.H<M>,
  { done, total }: { readonly done: number; readonly total: number },
  label: string,
) =>
  Progress(h, {
    key: "progress",
    props: {
      value: total === 0 ? null : (done / total) * 100,
      valueText: `${Bytes.format(done)} of ${Bytes.format(total)}`,
    },
    view: (progress) =>
      progress
        .root(h.div.class("flex flex-col gap-1.5 text-xs"))
        .children(
          h.div
            .class("flex justify-between gap-3 text-muted-foreground tabular-nums")
            .children(
              progress.label(h.span).children(label),
              progress.value(h.span).children(progress.valueText),
            ),
          progress
            .track(h.div.class("h-1.5 overflow-hidden rounded-full bg-muted"))
            .children(progress.indicator(h.div.class("h-full rounded-full bg-brand"))),
        ),
  });

/** The node asks for the same right again before a restore goes on. */
const recoveryChecks = (operation: Runtime.Operation | null): ReadonlyArray<Access.Check> =>
  operation?.state === "needs_attention" &&
  operation.kind === "volume.restore" &&
  operation.volumeId !== undefined
    ? [{ action: "volume.restore", targets: { volume: operation.volumeId } }]
    : [];

export const OperationDetail = Html.component({
  name: "OperationDetail",
  props: Schema.Struct({
    operationId: Ids.OperationId,
    /** Draws the steps as a branch of the activity they belong to. */
    timeline: Schema.optionalKey(Schema.Boolean),
  }),
  model: Schema.Struct({
    look: LogState,
    log: Schema.NullOr(Schema.Finite),
    pending: Schema.NullOr(Pending),
    abandoning: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: OperationDetailMessage,
  queries: {
    operation: {
      query: GetOperation,
      args: ({ props }) => ({ params: { operationId: props.operationId } }),
    },
    access: {
      query: CheckAccess,
      args: ({ queries }) =>
        checking(recoveryChecks(retainedQueryValue(queries.operation)?.operation ?? null)),
    },
    log: {
      query: ReadOperationLog,
      args: ({ props, model }) =>
        model.log === null ? undefined : { params: { operationId: props.operationId }, query: {} },
    },
  },
}).make({
  init: () => ({
    look: initialLog,
    log: null,
    pending: null,
    abandoning: false,
    problem: null,
  }),
  subscriptions: ({ model }) =>
    model.log === null
      ? []
      : followLogLook((action) => OperationDetailMessage.ActedLog({ action })),
  update: ($, message) => {
    const { operationId } = $.props;
    const failed = (action: Pending) => (problem: Problem) =>
      OperationDetailMessage.FailedAction({ action, problem });
    const idle = $.model.pending === null;
    return OperationDetailMessage.match(message, {
      ToggledLog: ({ step }) => $.evolve({ log: (open) => (open === step ? null : step) }),
      ClickedRetryStep: () =>
        idle
          ? $.evolve({ pending: "retry", problem: null }).run(
              RecoverOperation.make({ operationId, decision: "retry" }).pipe(
                Command.match({
                  onSuccess: () => OperationDetailMessage.SucceededRetry(),
                  onFailure: failed("retry"),
                }),
              ),
            )
          : $.model,
      ClickedAbandon: () => $.evolve({ abandoning: true, problem: null }),
      ClosedAbandon: () => $.evolve({ abandoning: false, problem: null }),
      ConfirmedAbandon: () =>
        idle
          ? $.evolve({ pending: "abandon", problem: null }).run(
              RecoverOperation.make({ operationId, decision: "abandon" }).pipe(
                Command.match({
                  onSuccess: ({ state, error }) =>
                    OperationDetailMessage.SucceededAbandon({ state, error }),
                  onFailure: failed("abandon"),
                }),
              ),
            )
          : $.model,
      ClickedStop: () =>
        idle
          ? $.evolve({ pending: "stop", problem: null }).run(
              CancelOperation.make({ operationId }).pipe(
                Command.match({
                  onSuccess: () => OperationDetailMessage.SucceededStop(),
                  onFailure: failed("stop"),
                }),
              ),
            )
          : $.model,
      SucceededRetry: () =>
        $.evolve({ pending: null }).send(ToastProvider, notice("success", "Retrying step")),
      SucceededAbandon: (operation) => {
        const told = recoveryNotice(operation);
        return $.evolve({ pending: null, abandoning: false }).send(
          ToastProvider,
          notice(told.type, told.title, "description" in told ? told.description : undefined),
        );
      },
      SucceededStop: () =>
        $.evolve({ pending: null }).send(ToastProvider, notice("info", "Stopping the operation")),
      FailedAction: ({ action, problem }) =>
        action === "abandon" && $.model.abandoning
          ? $.evolve({ pending: null, problem })
          : $.evolve({ pending: null }).send(
              ToastProvider,
              failureNotice(FAILURES[action], problem),
            ),
      ClickedReload: () => $.run(RetryReads.make().pipe(Command.asNoop)),
      ActedLog: ({ action }) => {
        const look = applyLog($.model.look, action, []);
        const keep = keepLogLook(look, action);
        const next = $.evolve({ look });
        return keep === null ? next : next.run(keep.pipe(Command.asNoop));
      },
      ClickedCopy: ({ output }) =>
        $.run(
          CopyText.make({ text: Redacted.make(plainLog(output)) }).pipe(
            Command.map((copied) => OperationDetailMessage.SettledCopy({ copied })),
          ),
        ),
      SettledCopy: ({ copied }) => $.send(ToastProvider, copiedNotice("Log", copied)),
    });
  },
  view: (h, model) => {
    const { operation: read } = h.queries;
    const operation = retainedQueryValue(read)?.operation ?? null;
    const failure = AsyncResult.isFailure(read)
      ? ProblemBanner(h, {
          title: `Could not ${operation === null ? "load" : "refresh"} this operation`,
          error: read.cause,
          retry: { onPress: OperationDetailMessage.ClickedReload(), pending: read.waiting },
        })
      : null;
    if (operation === null)
      return h.div.class("flex flex-col").children(
        failure ??
          h.div
            .class(cn("grid place-items-center p-6", h.props.timeline === true && "ml-5"))
            .attrs({
              "data-slot": "waiting",
              role: "status",
              "aria-label": "Loading the operation",
            })
            .children(Spinner(h, "text-muted-foreground")),
      );
    const blamed = stepToBlame(operation);
    const timeline = h.props.timeline === true;
    const branch = timeline ? "border-l border-input pb-1.5 pl-5" : undefined;
    return h.div.class(cn("flex min-w-0 flex-col", !timeline && "gap-3")).children(
      failure === null ? null : h.div.class(branch).children(failure),
      operation.error !== null && blamed === null
        ? h.div.class(branch).children(ProblemBanner(h, { error: problemWith(operation.error) }))
        : null,
      operation.progress === undefined
        ? null
        : h.div.class(branch).children(OperationProgressBar(h, operation.progress, "Progress")),
      h.ol.attr("aria-label", "Operation steps").children(
        operation.steps.map((step) =>
          StepRow(h, {
            step,
            timeline,
            error: step === blamed ? operation.error : null,
            open: model.log === step.index,
            log: h.queries.log,
            wrap: model.look.wrap,
          }),
        ),
      ),
      isStoppable(operation)
        ? h.div.class(timeline && "my-2 ml-5").children(
            Button(h, {
              size: "sm",
              loading: model.pending === "stop",
              onPress: OperationDetailMessage.ClickedStop(),
              children: ["Stop operation"],
            }),
          )
        : null,
      operation.state === "needs_attention"
        ? h.div
            .class("flex flex-wrap items-center gap-2", timeline && "my-2 ml-5")
            .children(Recovery(h, operation, model.pending, h.queries.access))
        : null,
      ConfirmDialog(h, {
        key: "abandon",
        props: {
          open: model.abandoning,
          title: "Abandon operation?",
          description:
            operation.kind === "volume.restore"
              ? "Abandon can leave half of the files, and the volume locked. Retry first, as that can still finish the restore."
              : "Alloco will stop active workers, skip the remaining steps, and mark this operation as cancelled. Start the change again if you still want to apply it.",
          confirmLabel: "Abandon",
          pending: model.pending === "abandon",
          problem: model.problem,
        },
        onEmit: {
          Confirmed: () => OperationDetailMessage.ConfirmedAbandon(),
          Closed: () => OperationDetailMessage.ClosedAbandon(),
        },
      }),
    );
  },
});

const Recovery = (
  h: H,
  operation: Runtime.Operation,
  pending: Pending | null,
  access: Query.Result<typeof CheckAccess>,
) => {
  if (recoveryChecks(operation).length > 0 && !gatesOf(access)(0).allowed)
    return decisionsOf(access) === null
      ? null
      : [
          h.p
            .class("text-sm text-muted-foreground")
            .children("Ask someone who may restore this volume to retry or abandon this."),
        ];
  return [
    Button(h, {
      size: "sm",
      variant: operation.kind === "volume.restore" ? "default" : "outline",
      loading: pending === "retry",
      disabled: pending !== null,
      onPress: OperationDetailMessage.ClickedRetryStep(),
      children: ["Retry"],
    }),
    Button(h, {
      size: "sm",
      variant: "destructive",
      disabled: pending !== null,
      onPress: OperationDetailMessage.ClickedAbandon(),
      children: ["Abandon"],
    }),
  ];
};

const StepTiming = (h: H, step: Runtime.OperationStep) => {
  if (step.startedAt === null) return ["Not started"];
  if (step.finishedAt === null)
    return [
      "Started ",
      RelativeTime(h, { key: `started-${step.index}`, props: { at: step.startedAt } }),
    ];
  return [
    "Finished ",
    RelativeTime(h, { key: `finished-${step.index}`, props: { at: step.finishedAt } }),
    ` (${durationBetween(step.startedAt, step.finishedAt)})`,
  ];
};

const StepStatus = (h: H, step: Runtime.OperationStep) =>
  step.state === "done"
    ? h.span.class("sr-only").children("Done")
    : h.p
        .class(
          "text-xs text-muted-foreground",
          step.state === "failed" && "text-destructive-foreground",
          step.state === "needs_attention" && "text-warning-foreground",
        )
        .children(
          step.state === "waiting" ? "Waiting" : OPERATION_STATES[step.state].label,
          step.startedAt !== null && step.finishedAt === null
            ? h.span
                .class("ml-2")
                .children(
                  "Started ",
                  RelativeTime(h, { key: `started-${step.index}`, props: { at: step.startedAt } }),
                )
            : null,
        );

const StepDuration = (h: H, step: Runtime.OperationStep) => {
  const { startedAt, finishedAt } = step;
  if (startedAt === null || finishedAt === null) return null;
  const took = durationBetween(startedAt, finishedAt);
  return InfoPopover(h, {
    key: `duration-${step.index}`,
    props: { align: "end" },
    view: (popover) =>
      h.span.class("contents").children(
        popover
          .trigger({
            element: PlainButton(h).class(
              "-my-1 min-h-7 min-w-10 shrink-0 rounded text-right text-xs text-muted-foreground tabular-nums underline decoration-muted-foreground/40 decoration-dotted underline-offset-2 focus-ring hover:text-foreground",
            ),
            openOnHover: true,
            delay: 300,
          })
          .attrs({ "aria-label": `Timing for ${stepLabel(step.tag)} (${took})` })
          .children(took),
        popover.portal(h.div)?.children(
          popover.positioner(h.div.class(INFO_POSITIONER)).children(
            popover
              .popup(h.div.class(INFO_POPUP.note, "tabular-nums"))
              .attr("aria-label", "Step timing")
              .children(
                h.dl
                  .class("grid gap-x-3 gap-y-1")
                  .children(
                    h.dt.class("text-muted-foreground").children("Started"),
                    h.dd.class("col-start-2").children(preciseTime(startedAt)),
                    h.dt.class("text-muted-foreground").children("Finished"),
                    h.dd.class("col-start-2").children(preciseTime(finishedAt)),
                  ),
              ),
          ),
        ),
      ),
  });
};

const LogButton = (
  h: H,
  step: Runtime.OperationStep,
  { open, last }: { readonly open: boolean; readonly last: boolean },
) => {
  const action = open ? "Hide log" : "View log";
  const label = `${action} for ${stepLabel(step.tag)}`;
  const onPress = OperationDetailMessage.ToggledLog({ step: step.index });
  return hasIssue(step)
    ? Button(h, {
        size: "xs",
        variant: "ghost",
        label,
        expanded: open,
        className: "-my-0.5 px-1.5 text-foreground pointer-coarse:my-0",
        onPress,
        children: [Icon(h, "fileText"), action],
      })
    : Hint(h, {
        key: `log-${step.index}`,
        props: {
          text: action,
          label,
          look: buttonLook({
            variant: "ghost",
            size: "icon-sm",
            className: cn("-my-1 text-muted-foreground pointer-coarse:-my-2", last && "ends-row"),
          }),
          attrs: { "aria-expanded": `${open}` },
        },
        onEmit: { Pressed: () => onPress },
        slots: { content: [Icon(h, "fileText")] },
      });
};

const StepRow = (
  h: H,
  {
    step,
    timeline,
    error,
    open,
    log,
    wrap,
  }: {
    readonly step: Runtime.OperationStep;
    readonly timeline: boolean;
    readonly error: string | null;
    readonly open: boolean;
    readonly log: AsyncResult.AsyncResult<Runtime.OperationLog, unknown>;
    readonly wrap: boolean;
  },
) => {
  const issue = hasIssue(step);
  const button = step.hasLogs === true ? LogButton(h, step, { open, last: !timeline }) : null;
  return h.li
    .key(`${step.index}:${step.attempts}`)
    .class(
      timeline
        ? "activity-branch text-xs text-foreground/90 @sm:text-sm"
        : "pb-3 pl-1 text-sm last:pb-0",
    )
    .attr("data-step", step.state)
    .children(
      h.div
        .class("flex items-start", timeline ? "max-w-lg gap-2" : "gap-3")
        .children(
          StatusDot(h, STEP_TONES[step.state], "mt-1.5"),
          h.div
            .class("min-w-0 flex-1 wrap-anywhere")
            .children(
              h.div
                .class("flex items-center", timeline ? "gap-2" : "gap-3")
                .children(
                  h.p
                    .class("min-w-0 flex-1 leading-5")
                    .children(
                      stepLabel(step.tag),
                      step.attempts > 1
                        ? h.span
                            .class("ml-2 text-xs text-muted-foreground")
                            .children(`(attempt ${step.attempts})`)
                        : null,
                    ),
                  issue ? null : button,
                  timeline ? StepDuration(h, step) : null,
                ),
              h.div
                .class("flex flex-wrap items-center gap-x-1.5 gap-y-1")
                .children(
                  timeline
                    ? StepStatus(h, step)
                    : h.p
                        .class("text-xs text-muted-foreground tabular-nums")
                        .children(...StepTiming(h, step)),
                  issue ? button : null,
                ),
            ),
        ),
      error === null
        ? null
        : h.div
            .class("mt-1 max-w-prose text-xs leading-4.5 wrap-anywhere", timeline ? "ml-4" : "ml-5")
            .attr("role", "alert")
            .children(
              h.p
                .class(
                  step.state === "needs_attention"
                    ? "text-warning-foreground"
                    : "text-destructive-foreground",
                )
                .children(linesOf(error).what),
              linesOf(error).rest.map((line) => h.p.key(line).children(line)),
            ),
      step.hasLogs === true
        ? FoldPanel(h, {
            key: `log-panel-${step.index}`,
            open,
            children: [
              h.div
                .class("mt-1 mb-2 ml-4 flex max-w-3xl flex-col gap-1")
                .children(StepLog(h, step, log, wrap)),
            ],
          })
        : null,
    );
};

const StepLog = (
  h: H,
  step: Runtime.OperationStep,
  read: AsyncResult.AsyncResult<Runtime.OperationLog, unknown>,
  wrap: boolean,
) => {
  const log = retainedQueryValue(read);
  if (log === null)
    return AsyncResult.isFailure(read)
      ? ProblemBanner(h, {
          title: "Could not load the log",
          error: read.cause,
          retry: { onPress: OperationDetailMessage.ClickedReload(), pending: read.waiting },
        })
      : h.div.class("text-muted-foreground").attr("data-slot", "waiting").children(Spinner(h));
  const entry = log.entries.find(
    (each) => each.step === step.index && each.attempts === step.attempts,
  );
  if (entry === undefined)
    return h.p
      .class("text-xs text-muted-foreground")
      .children("Log no longer available for this attempt.");
  return [
    h.div
      .key("head")
      .class("flex items-center justify-between gap-2 text-xs")
      .children(
        h.span
          .class(
            entry.outcome === "timed_out" ? "text-warning-foreground" : "text-muted-foreground",
          )
          .children(
            entry.outcome === "timed_out" ? "Timed out" : `Exit code ${entry.exitCode ?? "?"}`,
          ),
        h.div.class("flex items-center gap-1").children(
          ToolbarToggle(h, {
            key: "copy",
            props: { label: "Copy log", icon: "copy" },
            onEmit: { Pressed: () => OperationDetailMessage.ClickedCopy({ output: entry.output }) },
          }),
          ToolbarToggle(h, {
            key: "wrap",
            props: {
              label: "Wrap long lines",
              icon: "wrap",
              pressed: wrap,
              className: wrap ? "bg-secondary text-secondary-foreground" : "",
            },
            onEmit: {
              Pressed: () => OperationDetailMessage.ActedLog({ action: LogAction.ToggledWrap() }),
            },
          }),
        ),
      ),
    h.div
      .key("output")
      .class(
        "max-h-72 rounded-md bg-background px-2.5 py-3 font-mono text-xs leading-relaxed outline-none focus-ring-inset sm:px-4",
        wrap ? "overflow-x-hidden overflow-y-auto" : "overflow-auto",
      )
      .attrs({
        role: "log",
        "aria-live": "off",
        tabindex: "0",
        "aria-label": `Log for ${stepLabel(step.tag)}`,
      })
      .children(
        entry.output
          .trimEnd()
          .split("\n")
          .map((line, index) => OutputLine(h, line, wrap).key(`${index}`)),
      ),
  ];
};
