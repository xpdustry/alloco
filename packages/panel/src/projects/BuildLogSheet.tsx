import { useLayoutEffect, useRef, useState } from "react";

import { isActive, LOG_KEPT, useBuildLog, type LogSoFar } from "../api/builds.ts";
import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { stripAnsi } from "../console/ansi.ts";
import { AnsiText } from "../console/ConsoleLine.tsx";
import {
  atBottom,
  FollowToggle,
  LogArea,
  LogLine,
  LogToggles,
  useLogLook,
  type LogLook,
} from "../console/LogView.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { CopyButton } from "../ui/CopyButton.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "../ui/shadcn/sheet.tsx";
import { Time } from "../ui/Time.tsx";
import { SECRET_BADGE } from "../variables/SecretValue.tsx";
import { BUILD_STATES, dockerfileLabel, repoLabel } from "./buildView.ts";
import { RebuildButton } from "./RebuildButton.tsx";

type Build = Schemas["Build"];

function Lines({
  log,
  look,
  follow,
  onFollow,
}: {
  readonly log: LogSoFar;
  readonly look: LogLook;
  readonly follow: boolean;
  readonly onFollow: (follow: boolean) => void;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const pinnedAt = useRef<number | null>(null);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- keeps a live log scrolled to its newest line while the person follows it.
  useLayoutEffect(() => {
    const box = viewportRef.current;
    if (box !== null && follow && log.lines.length > 0) {
      box.scrollTop = box.scrollHeight;
      pinnedAt.current = box.scrollTop;
    }
  }, [log.lines, follow]);
  if (log.lines.length === 0) {
    return <EmptyState icon="terminal" title={log.done ? "No build output" : "Starting build…"} />;
  }
  return (
    <LogArea
      wrap={look.wrap}
      label="Build output"
      viewportRef={viewportRef}
      onScroll={(event) => {
        const box = event.currentTarget;
        if (follow && box.scrollTop === pinnedAt.current) return;
        const bottom = atBottom(box);
        if (bottom !== follow) onFollow(bottom);
      }}
      onLatest={follow ? null : () => onFollow(true)}
      className="flex-1 overflow-hidden rounded-md border border-border bg-background text-foreground"
    >
      {log.lines.map((line) => (
        <LogLine key={line.seq} wrap={look.wrap} stamps={false}>
          <AnsiText text={line.text} />
        </LogLine>
      ))}
    </LogArea>
  );
}

/** Arguments shown before "Show all" opens the rest. */
const ARGS_SHOWN = 4;

function BuildArgs({ args }: { readonly args: Build["args"] }) {
  const [all, setAll] = useState(false);
  const entries = Object.entries(args);
  if (entries.length === 0) return null;
  const shown = all ? entries : entries.slice(0, ARGS_SHOWN);
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <dl aria-label="Build arguments" className="contents">
        {shown.map(([name, arg]) => (
          <div
            key={name}
            className="flex max-w-full min-w-0 items-center rounded-md border border-border px-1.5 py-0.5 font-mono text-xs"
          >
            <dt className="font-medium">{name}</dt>
            {arg.secret ? (
              <dd className="ml-1.5 font-sans">{SECRET_BADGE}</dd>
            ) : (
              <dd className="min-w-0 wrap-anywhere text-muted-foreground">
                <span aria-hidden>=</span>
                {arg.value}
              </dd>
            )}
          </div>
        ))}
      </dl>
      {entries.length > ARGS_SHOWN ? (
        <Button
          size="xs"
          variant="ghost"
          aria-expanded={all}
          className="text-muted-foreground"
          onClick={() => setAll(!all)}
        >
          {all ? "Show fewer" : `Show all ${entries.length}`}
        </Button>
      ) : null}
    </div>
  );
}

function LogBody({
  org,
  build,
  onCancel,
  cancelling,
}: {
  readonly org: string;
  readonly build: Build;
  readonly onCancel: () => void;
  readonly cancelling: boolean;
}) {
  const log = useBuildLog(build.id);
  const look = useLogLook();
  const [follow, setFollow] = useState(true);
  const live = isActive(build.state);
  const cancel = useCapability({
    action: "build.cancel",
    targets: { project: build.projectId, resource: build.id },
  });
  const text = log.data?.lines.map((line) => stripAnsi(line.text)).join("\n") ?? "";
  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col gap-2 p-4">
        {build.error === null ? null : (
          <p className="flex items-start gap-1.5 text-sm text-destructive">
            <Icon name="alert" className="mt-0.5 size-3.5" />
            {build.error}
          </p>
        )}
        <Loaded query={log}>
          {(data) => (
            <>
              <div className="flex min-h-8 items-center justify-between gap-2">
                <p className="text-xs text-muted-foreground">
                  {data.trimmed === 0
                    ? null
                    : `Showing the latest ${LOG_KEPT.toLocaleString("en")} lines.`}
                </p>
                <div className="flex shrink-0 items-center gap-1">
                  <LogToggles look={look} stamps={false} />
                  {live ? <FollowToggle follow={follow} onFollow={setFollow} /> : null}
                </div>
              </div>
              <Lines log={data} look={look} follow={follow} onFollow={setFollow} />
            </>
          )}
        </Loaded>
      </div>
      <SheetFooter className="flex-row flex-wrap justify-end border-t">
        {live ? (
          <GatedButton
            gate={cancel}
            size="sm"
            variant="destructive"
            loading={cancelling}
            onClick={onCancel}
          >
            <Icon name="stop" />
            Cancel build
          </GatedButton>
        ) : (
          <RebuildButton org={org} build={build} variant="ghost" />
        )}
        {text === "" ? null : (
          <CopyButton text={text} what="Log">
            Copy log
          </CopyButton>
        )}
      </SheetFooter>
    </>
  );
}

export function BuildLogSheet({
  org,
  build,
  open,
  onOpenChange,
  onCancel,
  cancelling,
}: {
  readonly org: string;
  readonly build: Build;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCancel: () => void;
  readonly cancelling: boolean;
}) {
  const state = BUILD_STATES[build.state];
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-3xl">
        <SheetHeader className="border-b pr-12">
          <SheetTitle className="flex flex-wrap items-center gap-2 break-words">
            <span className="min-w-0">{repoLabel(build.repository)}</span>
            <Badge tone={state.tone}>{state.label}</Badge>
          </SheetTitle>
          <SheetDescription className="break-words">
            <span className="font-mono">{build.ref}</span>, {dockerfileLabel(build)}, started{" "}
            <Time at={build.createdAt} />.
          </SheetDescription>
          <BuildArgs args={build.args} />
        </SheetHeader>
        {open ? (
          <LogBody org={org} build={build} onCancel={onCancel} cancelling={cancelling} />
        ) : null}
      </SheetContent>
    </Sheet>
  );
}
