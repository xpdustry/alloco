import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import {
  offeredRelease,
  type StartedUpdate,
  systemUpdateQuery,
  type UpdateProgress,
  useCheckSystemUpdate,
  useStartSystemUpdate,
  useUpdateProgress,
} from "../api/system.ts";
import { Badge, type BadgeTone } from "../ui/Badge.tsx";
import { Card, CardBody, CardHeader, Detail } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { CopyableValue } from "../ui/CopyButton.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon, type IconName } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { Time } from "../ui/Time.tsx";

type Status = Schemas["SystemUpdateStatus"];

const STAGES: Readonly<
  Record<Schemas["SystemUpdateStage"], { readonly label: string; readonly tone: BadgeTone }>
> = {
  running: { label: "Updating", tone: "info" },
  rolling_back: { label: "Rolling back", tone: "warning" },
  awaiting_previous: { label: "Restoring previous", tone: "warning" },
  done: { label: "Updated", tone: "success" },
  rolled_back: { label: "Rolled back", tone: "danger" },
};

const RESTARTS: typeof STAGES = {
  running: { label: "Restarting", tone: "info" },
  rolling_back: { label: "Rolling back", tone: "warning" },
  awaiting_previous: { label: "Restoring previous", tone: "warning" },
  done: { label: "Restarted", tone: "success" },
  rolled_back: { label: "Restart rolled back", tone: "danger" },
};

type NoticeTone = "muted" | "info" | "success" | "warning" | "danger";

const NOTICE_ICONS: Readonly<Record<NoticeTone, IconName>> = {
  muted: "info",
  info: "info",
  success: "check",
  warning: "alert",
  danger: "error",
};

export function Notice({
  tone,
  children,
  busy = false,
}: {
  readonly tone: NoticeTone;
  readonly children: ReactNode;
  readonly busy?: boolean;
}) {
  return (
    <div
      role="status"
      className={cn(
        "flex items-start gap-2 rounded-md border px-3 py-2 text-xs",
        tone === "muted" && "border-border bg-muted/40 text-muted-foreground",
        tone === "info" && "border-info/30 bg-info/10 text-info-foreground",
        tone === "success" && "border-success/30 bg-success/10 text-success-foreground",
        tone === "warning" && "border-warning/30 bg-warning/10 text-warning-foreground",
        tone === "danger" && "border-destructive/30 bg-destructive/10 text-destructive-foreground",
      )}
    >
      <span aria-hidden className="relative mt-px grid size-3.5 shrink-0 place-items-center">
        <Icon name={NOTICE_ICONS[tone]} className={cn("size-3.5", busy && "animate-grace-out")} />
        {busy ? <Spinner role="presentation" className="absolute size-3.5" /> : null}
      </span>
      <div className="min-w-0 break-words">{children}</div>
    </div>
  );
}

function LatestRelease({ status }: { readonly status: Status }) {
  const release = status.available;
  if (release === null) return <span className="text-muted-foreground">Not checked yet</span>;
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      <span className="font-mono">{release.version}</span>
      {release.upToDate ? (
        <Badge tone="neutral">Up to date</Badge>
      ) : (
        <Badge tone="info">Update available</Badge>
      )}
      <span className="text-xs text-muted-foreground">
        checked <Time at={release.checkedAt} />
      </span>
    </span>
  );
}

function LastUpdate({ status }: { readonly status: Status }) {
  const { record } = status;
  if (record === null) return <span className="text-muted-foreground">None yet</span>;
  const stage = status.needsRecovery
    ? ({ tone: "warning", label: "Interrupted" } as const)
    : record.kind === "restart"
      ? RESTARTS[record.stage]
      : STAGES[record.stage];
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      <Badge tone={stage.tone}>{stage.label}</Badge>
      <span className="font-mono">{record.targetVersion}</span>
      <span className="text-xs text-muted-foreground">
        <Time at={record.updatedAt} />
      </span>
    </span>
  );
}

function Recovery({ record }: { readonly record: Status["record"] }) {
  const what = record?.kind === "restart" ? "restart" : "update";
  return (
    <Notice tone="warning">
      <p>
        The {what} was interrupted. Scheduled backups are paused until it finishes or rolls back.
      </p>
      <p className="mt-1">
        {record?.stage !== "running" ? (
          what === "restart" ? (
            "Resume to finish restoring alloco as it ran before the restart."
          ) : (
            "Resume to finish restoring the previous release."
          )
        ) : record.kind === "restart" ? (
          <>
            If the restarted node fails its health check on resume, alloco restores the database as
            it was before the restart. Changes made since the restart began may be lost.
          </>
        ) : (
          <>
            If <span className="font-mono">{record.targetVersion}</span> fails its health check on
            resume, alloco restores the previous release and database. Changes made since the update
            began may be lost.
          </>
        )}
      </p>
      <p className="mt-1">
        Run this on the host for the full <code>alloco update resume</code> command.
      </p>
      <CopyableValue
        text="docker exec alloco alloco update status"
        what="Recovery command"
        className="mt-1 font-semibold pointer-coarse:min-h-10 [&>span]:break-normal"
      />
    </Notice>
  );
}

function Followed({
  progress,
  status,
}: {
  readonly progress: UpdateProgress;
  readonly status: Status;
}) {
  switch (progress.kind) {
    case "working":
      return (
        <Notice tone="info" busy>
          {progress.label}… The panel reconnects once alloco answers again.
        </Notice>
      );
    case "done":
      return (
        <Notice tone="success">
          Updated to <span className="font-mono">{progress.version}</span>.
        </Notice>
      );
    case "rolled_back":
      return (
        <Notice tone="danger">
          The update rolled back. The previous release is running again.
          {progress.failure === null ? null : <p className="mt-1">{progress.failure}</p>}
        </Notice>
      );
    case "interrupted":
      return <Recovery record={status.record} />;
    case "stalled":
      return (
        <Notice tone="danger">
          The updater stopped before it began. Read why with{" "}
          <CopyableValue text="docker logs alloco-updater" what="Updater log command" /> on the
          host.
        </Notice>
      );
    case "timed_out":
      return (
        <Notice tone="warning">
          <p>The update has taken more than 3 minutes. Check the updater log on the host.</p>
          <CopyableValue
            text="docker logs --tail 50 alloco-updater"
            what="Updater log command"
            className="mt-1 font-semibold pointer-coarse:min-h-10 [&>span]:break-normal"
          />
          <p className="mt-1">
            If the updater stopped before finishing, resume it with{" "}
            <CopyableValue text="docker start alloco-updater" what="Resume command" />.
          </p>
        </Notice>
      );
  }
}

// An idle status can predate our POST if the node went away before the first poll.
const unresolvedTimeout = (
  started: StartedUpdate | null,
  progress: UpdateProgress | undefined,
  status: Status | undefined,
) => {
  if (started === null || progress?.kind !== "timed_out" || status?.needsRecovery) return false;
  const record = status?.record;
  return (
    record?.updateId !== started.updateId ||
    (record.stage !== "done" && record.stage !== "rolled_back")
  );
};

function UpdateState({
  status,
  started,
  progress,
}: {
  readonly status: Status;
  readonly started: StartedUpdate | null;
  readonly progress: UpdateProgress | undefined;
}) {
  if (
    started !== null &&
    (progress === undefined ||
      progress.kind === "working" ||
      (progress.kind === "stalled" && !status.inProgress && !status.needsRecovery) ||
      unresolvedTimeout(started, progress, status) ||
      (status.record?.updateId === started.updateId &&
        (progress.kind === "done" || progress.kind === "rolled_back")))
  ) {
    return (
      <Followed
        progress={progress ?? { kind: "working", label: `Updating to ${started.targetVersion}` }}
        status={status}
      />
    );
  }
  if (status.needsRecovery) return <Recovery record={status.record} />;
  if (status.inProgress) {
    return (
      <Notice tone="info" busy>
        An update is under way. This page follows it until it settles.
      </Notice>
    );
  }
  if (status.record?.stage === "rolled_back" && status.record.failure !== null) {
    return (
      <Notice tone="danger">
        The previous release is running again. <span>{status.record.failure}</span>
      </Notice>
    );
  }
  return null;
}

function Body({
  status,
  started,
  progress,
}: {
  readonly status: Status;
  readonly started: StartedUpdate | null;
  readonly progress: UpdateProgress | undefined;
}) {
  return (
    <CardBody className="flex flex-col gap-4">
      {status.supported ? null : (
        <Notice tone="muted">
          <span className="font-medium text-foreground">Updating from the panel is off.</span>{" "}
          {status.unsupportedReason}
        </Notice>
      )}
      <dl className="grid grid-cols-2 gap-3 lg:grid-cols-3 max-lg:[&>div:last-child]:col-span-2">
        <Detail label="Running version" mono>
          {status.version}
        </Detail>
        <Detail label="Latest release">
          <LatestRelease status={status} />
        </Detail>
        <Detail label="Last update or restart">
          <LastUpdate status={status} />
        </Detail>
      </dl>
      <UpdateState status={status} started={started} progress={progress} />
    </CardBody>
  );
}

export function UpdatesCard() {
  const update = useQuery(systemUpdateQuery);
  const check = useCheckSystemUpdate();
  const start = useStartSystemUpdate();
  const gate = useCapability({ action: "system.update", targets: {} });
  const [confirming, setConfirming] = useState<Schemas["SystemRelease"] | null>(null);
  const [started, setStarted] = useState<StartedUpdate | null>(null);
  const progress = useUpdateProgress(started);
  const settled = progress.data !== undefined && progress.data.kind !== "working";
  const following =
    (started !== null && !settled) ||
    update.data?.inProgress === true ||
    unresolvedTimeout(started, progress.data, update.data);
  const release = update.data === undefined ? null : offeredRelease(update.data);
  const running = update.data === undefined ? null : update.data.version;
  return (
    <Card>
      <CardHeader
        title="Updates"
        stack={release !== null && !following}
        className="pointer-coarse:[&_button]:h-10"
        actions={
          <>
            <GatedButton
              gate={gate}
              size="sm"
              loading={check.isPending}
              disabled={following}
              onClick={() => check.mutate()}
            >
              <Icon name="refresh" />
              {release && !following ? (
                <span>
                  Check<span className="max-lg:sr-only"> for updates</span>
                </span>
              ) : (
                "Check for updates"
              )}
            </GatedButton>
            {release === null || following ? null : (
              <GatedButton
                gate={gate}
                size="sm"
                variant="default"
                onClick={() => setConfirming(release)}
              >
                <Icon name="download" />
                Update to {release.version}
              </GatedButton>
            )}
          </>
        }
      />
      {check.error === null ? null : (
        <ProblemBanner
          className="mx-4 mt-4"
          error={check.error}
          title="Could not check for updates"
          onRetry={() => check.mutate()}
          retrying={check.isPending}
        />
      )}
      <Loaded query={update} className="m-4">
        {(status) => <Body status={status} started={started} progress={progress.data} />}
      </Loaded>
      {confirming === null || running === null ? null : (
        <ConfirmDialog
          title={`Update alloco to ${confirming.version}?`}
          confirmLabel={`Update to ${confirming.version}`}
          pending={start.isPending}
          error={start.error}
          onClose={() => {
            start.reset();
            setConfirming(null);
          }}
          onConfirm={() =>
            start.mutate(confirming.allocoImage, {
              onSuccess: (begun) => {
                setStarted({
                  updateId: begun.updateId,
                  targetVersion: begun.targetVersion,
                  fromVersion: running,
                  at: Date.now(),
                });
                setConfirming(null);
              },
            })
          }
        >
          <p>
            alloco {running} stops and {confirming.version} takes its place. The panel and API are
            unreachable for about 15 to 60 seconds. Servers keep running.
          </p>
          <p>
            If {confirming.version} does not stay ready, the node goes back to {running} on its own,
            database included.
          </p>
        </ConfirmDialog>
      )}
    </Card>
  );
}
