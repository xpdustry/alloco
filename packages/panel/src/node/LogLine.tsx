/**
 * One line of alloco's own log: a severity rail, its time, and what it says on one row. A request
 * line reads as `GET /path 200 14ms`; any other shows its message, its cause's first line and its
 * annotations. Opening it shows every annotation, the whole cause and the raw line.
 */
import { Collapsible } from "@base-ui/react/collapsible";
import { useState } from "react";

import type { Schemas } from "../api/client.ts";
import type { LogLevel } from "../api/system.ts";
import { cn } from "../ui/cn.ts";
import { CopyButton } from "../ui/CopyButton.tsx";
import { Clock, Time } from "../ui/Time.tsx";

type Entry = Schemas["SystemLogEntry"];

/** Effect's six levels in the four buckets the server counts. */
const bucketOf = (level: string | null): LogLevel => {
  if (level === "TRACE" || level === "DEBUG") return "DEBUG";
  if (level === "WARN") return "WARN";
  return level === "ERROR" || level === "FATAL" ? "ERROR" : "INFO";
};

const RAIL: Readonly<Record<LogLevel, string>> = {
  DEBUG: "border-l-muted-foreground/35",
  INFO: "border-l-info/35",
  WARN: "border-l-warning",
  ERROR: "border-l-destructive",
};

/** Ids that tell lines apart least at a glance: phones keep them for the drawer. */
const TRAILING = new Set(["requestId", "fiberId"]);

/** What a request line's own row already says. */
const REQUEST_FIELDS = new Set(["method", "path", "status", "durationMs"]);

/** An annotation's value as the log wrote it: text as is, anything else as JSON. */
const shown = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));

const orderedAnnotations = (entry: Entry): ReadonlyArray<readonly [string, string]> =>
  Object.entries(entry.annotations ?? {})
    .toSorted(([a], [b]) => Number(TRAILING.has(a)) - Number(TRAILING.has(b)))
    .map(([key, value]) => [key, shown(value)] as const);

interface Request {
  readonly method: string;
  readonly path: string;
  readonly status: number | null;
  readonly durationMs: number | null;
}

/** `http.request`, as `api/Security.ts` logs every request. */
const requestOf = (entry: Entry): Request | null => {
  const { method, path, status, durationMs } = entry.annotations ?? {};
  if (entry.message !== "http.request" || typeof method !== "string" || typeof path !== "string") {
    return null;
  }
  return {
    method,
    path,
    status: typeof status === "number" ? status : null,
    durationMs: typeof durationMs === "number" ? durationMs : null,
  };
};

type StatusClass = "2" | "3" | "4" | "5";

const STATUS_TONES: Readonly<Record<StatusClass, string>> = {
  "2": "text-success-foreground",
  "3": "text-info-foreground",
  "4": "text-warning-foreground",
  "5": "text-destructive-foreground",
};

const isStatusClass = (digit: string): digit is StatusClass => Object.hasOwn(STATUS_TONES, digit);

const statusTone = (status: number) => {
  const digit = String(status).charAt(0);
  return isStatusClass(digit) ? STATUS_TONES[digit] : "";
};

/** `text` with every case-blind match of `needle` marked, as the server matched it. */
function Marked({ text, needle }: { readonly text: string; readonly needle: string }) {
  if (needle === "") return text;
  const lower = text.toLowerCase();
  const target = needle.toLowerCase();
  const parts: Array<{ readonly text: string; readonly hit: boolean; readonly at: number }> = [];
  let from = 0;
  for (let at = lower.indexOf(target); at !== -1; at = lower.indexOf(target, from)) {
    if (at > from) parts.push({ text: text.slice(from, at), hit: false, at: from });
    parts.push({ text: text.slice(at, at + target.length), hit: true, at });
    from = at + target.length;
  }
  if (from < text.length) parts.push({ text: text.slice(from), hit: false, at: from });
  return parts.map((part) =>
    part.hit ? (
      <mark key={part.at} className="rounded-sm bg-warning/30 text-foreground">
        {part.text}
      </mark>
    ) : (
      <span key={part.at}>{part.text}</span>
    ),
  );
}

function Pairs({
  pairs,
  needle,
}: {
  readonly pairs: ReadonlyArray<readonly [string, string]>;
  readonly needle: string;
}) {
  return pairs.map(([key, value]) => (
    <span key={key} className={cn("mr-2", TRAILING.has(key) && "max-sm:hidden")}>
      <span className="text-muted-foreground">
        <Marked text={key} needle={needle} />=
      </span>
      <Marked text={value} needle={needle} />
    </span>
  ));
}

function Detail({ entry, wrap }: { readonly entry: Entry; readonly wrap: boolean }) {
  const annotations = orderedAnnotations(entry);
  return (
    <div className="grid grid-cols-1 gap-2.5 border-t border-border/60 py-2.5 pr-3 pl-3 sm:pl-19">
      {entry.timestamp === null ? null : (
        <p className="text-xs text-muted-foreground">
          Logged <Time at={entry.timestamp} />,{" "}
          <span className="font-mono text-2xs text-muted-foreground">{entry.timestamp}</span>
        </p>
      )}
      {annotations.length === 0 ? null : (
        <dl className="grid grid-cols-1 gap-y-1 font-mono text-xs">
          {annotations.map(([key, value]) => (
            <div key={key} className="flex flex-col sm:flex-row sm:gap-4">
              <dt className="shrink-0 text-muted-foreground sm:w-32 sm:truncate">{key}</dt>
              <dd className="min-w-0 wrap-anywhere text-foreground/85">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {entry.cause === null ? null : (
        <pre
          className={cn(
            "max-h-60 overflow-auto rounded-md bg-muted/60 px-2.5 py-2 font-mono text-2xs text-destructive-foreground",
            wrap ? "wrap-anywhere whitespace-pre-wrap" : "whitespace-pre",
          )}
        >
          {entry.cause}
        </pre>
      )}
      <div className="flex items-start gap-1.5">
        <code
          className={cn(
            "min-w-0 flex-1 pt-1.5 font-mono text-2xs text-muted-foreground",
            wrap ? "wrap-anywhere" : "truncate",
          )}
        >
          {entry.raw}
        </code>
        <CopyButton text={entry.raw} what="Log line" />
      </div>
    </div>
  );
}

/** The request as `GET /path`, or the line's message. */
function Headline({
  entry,
  request,
  needle,
}: {
  readonly entry: Entry;
  readonly request: Request | null;
  readonly needle: string;
}) {
  if (request === null) return <Marked text={entry.message} needle={needle} />;
  return (
    <>
      <span className="mr-1.5 font-semibold text-foreground/85">
        <Marked text={request.method} needle={needle} />
      </span>
      <Marked text={request.path} needle={needle} />
    </>
  );
}

/** The cause's first line, then the annotations, muted. */
function Aside({
  cause,
  annotations,
  needle,
  className,
}: {
  readonly cause: string | null;
  readonly annotations: ReadonlyArray<readonly [string, string]>;
  readonly needle: string;
  readonly className: string;
}) {
  if (annotations.length === 0 && cause === null) return null;
  // Trace ids alone never earn a phone line of their own.
  const onPhones = cause !== null || annotations.some(([key]) => !TRAILING.has(key));
  return (
    <span
      className={cn(
        "min-w-0 font-mono text-2xs text-muted-foreground sm:flex-1",
        className,
        !onPhones && "max-sm:hidden",
      )}
    >
      {cause === null ? null : (
        <span className="mr-2 text-destructive-foreground">
          <Marked text={cause.split("\n")[0] ?? ""} needle={needle} />
        </span>
      )}
      <Pairs pairs={annotations} needle={needle} />
    </span>
  );
}

/** What a line says on its row: the request, or the message, its cause and annotations. */
function Summary({
  entry,
  needle,
  wrap,
}: {
  readonly entry: Entry;
  readonly needle: string;
  readonly wrap: boolean;
}) {
  const request = requestOf(entry);
  // A request's row already says its fields, and its trace ids wait in the drawer.
  const annotations = orderedAnnotations(entry).filter(
    ([key]) => request === null || !(REQUEST_FIELDS.has(key) || TRAILING.has(key)),
  );
  const clip = wrap ? "wrap-anywhere" : "truncate";
  return (
    <span
      className={cn(
        "flex min-w-0 flex-1 flex-col gap-px sm:flex-row sm:items-baseline sm:gap-3",
        wrap && "sm:flex-wrap sm:gap-y-0.5",
      )}
    >
      <span className={cn("font-mono text-xs font-medium text-foreground sm:max-w-3/5", clip)}>
        <Headline entry={entry} request={request} needle={needle} />
      </span>
      <Aside cause={entry.cause} annotations={annotations} needle={needle} className={clip} />
    </span>
  );
}

function Outcome({ entry }: { readonly entry: Entry }) {
  const request = requestOf(entry);
  if (request === null || (request.status === null && request.durationMs === null)) return null;
  return (
    <span className="shrink-0 font-mono text-2xs whitespace-nowrap text-muted-foreground tabular-nums">
      {request.status === null ? null : (
        <span className={cn("font-semibold", statusTone(request.status))}>{request.status}</span>
      )}
      {request.durationMs === null ? null : ` ${request.durationMs}ms`}
    </span>
  );
}

export function LogLine({
  entry,
  needle,
  wrap,
}: {
  readonly entry: Entry;
  readonly needle: string;
  readonly wrap: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible.Root
      open={open}
      onOpenChange={setOpen}
      className={cn(
        "border-b border-l-2 border-b-border/50 last:border-b-0",
        RAIL[bucketOf(entry.level)],
        open && "bg-muted/30",
      )}
    >
      <Collapsible.Trigger className="flex w-full cursor-pointer items-baseline gap-2 py-1.5 pr-2.5 pl-3 text-left outline-none hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring focus-visible:ring-inset sm:gap-3 sm:pr-3">
        <span className="w-13 shrink-0 font-mono text-2xs text-muted-foreground">
          {entry.timestamp === null ? "–" : <Clock at={entry.timestamp} precision="seconds" />}
        </span>
        <Summary entry={entry} needle={needle} wrap={wrap} />
        <Outcome entry={entry} />
      </Collapsible.Trigger>
      <Collapsible.Panel className="collapsible-panel">
        <Detail entry={entry} wrap={wrap} />
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}
