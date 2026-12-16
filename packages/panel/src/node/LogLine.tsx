import { useState } from "react";

import type { Schemas } from "../api/client.ts";
import type { LogLevel } from "../api/system.ts";
import { cn } from "../ui/cn.ts";
import { CopyButton } from "../ui/CopyButton.tsx";
/**
 * One line of alloco's own log: a severity rail, its time, and what it says on one row. A request
 * line reads as `GET /path 200 14ms`; any other shows its message, its cause's first line and its
 * annotations. Opening it shows each field once and copies the raw line.
 */
import { Disclosure } from "../ui/Disclosure.tsx";
import { Clock, Time } from "../ui/Time.tsx";
import { contextOf, splitAnnotations, TRAILING } from "./logFields.ts";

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

/** What a request line's own row already says. */
const REQUEST_FIELDS = new Set(["method", "path", "status", "durationMs"]);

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

function Fields({
  pairs,
  muted = false,
}: {
  readonly pairs: ReadonlyArray<readonly [string, string]>;
  readonly muted?: boolean;
}) {
  return pairs.map(([key, value]) => (
    <div key={key} className="flex flex-col wrap-anywhere sm:flex-row sm:gap-4">
      <dt className="shrink-0 text-muted-foreground sm:w-32 sm:truncate">{key}</dt>
      <dd
        className={cn(
          "min-w-0 wrap-anywhere",
          muted ? "text-muted-foreground" : "text-foreground/85",
        )}
      >
        {value}
      </dd>
    </div>
  ));
}

/**
 * Every field once: the annotations that say something, the names of those left unset, the
 * context only the raw line carries, the whole cause, and a copy of the raw line itself.
 */
function Detail({ entry, wrap }: { readonly entry: Entry; readonly wrap: boolean }) {
  const { set, unset } = splitAnnotations(entry);
  const context = contextOf(entry.raw);
  return (
    <div className="grid grid-cols-1 gap-2.5 border-t border-border/60 py-2 pr-2 pl-3 sm:pr-3 sm:pl-19">
      <div className="flex min-h-6 items-center gap-2">
        <p className="min-w-0 flex-1 text-xs text-muted-foreground">
          {entry.level === null ? null : (
            <span className="mr-2 font-mono font-medium text-foreground">{entry.level}</span>
          )}
          {entry.timestamp === null ? (
            "Logged without a time"
          ) : (
            <>
              Logged <Time at={entry.timestamp} />,{" "}
              <span className="font-mono text-2xs wrap-anywhere">{entry.timestamp}</span>
            </>
          )}
        </p>
        <CopyButton text={entry.raw} what="Log line as JSON" />
      </div>
      {set.length + unset.length === 0 ? null : (
        <dl className="grid grid-cols-1 gap-y-1 font-mono text-xs">
          <Fields pairs={set} />
          {unset.length === 0 ? null : <Fields pairs={[["Unset", unset.join(", ")]]} muted />}
        </dl>
      )}
      {context.length === 0 ? null : (
        <dl
          aria-label="Context"
          className="grid grid-cols-1 gap-y-1 border-t border-border/60 pt-2 font-mono text-xs"
        >
          <Fields pairs={context} />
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
        "min-w-0 font-mono text-2xs text-muted-foreground max-md:line-clamp-2 sm:flex-1",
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
  // A request's row already says its fields, its trace ids and unset fields wait in the drawer.
  const annotations = splitAnnotations(entry).set.filter(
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
    <Disclosure.Root
      open={open}
      onOpenChange={setOpen}
      className={cn(
        "border-b border-l-2 border-b-border/50 last:border-b-0",
        RAIL[bucketOf(entry.level)],
        open && "bg-muted/30",
      )}
    >
      <Disclosure.Trigger className="flex w-full cursor-pointer items-baseline gap-2 py-1.5 pr-2.5 pl-3 text-left focus-ring-inset hover:bg-muted/50 focus-visible:bg-muted/50 sm:gap-3 sm:pr-3 pointer-coarse:min-h-11">
        <span className="w-13 shrink-0 font-mono text-2xs text-muted-foreground">
          {entry.timestamp === null ? "–" : <Clock at={entry.timestamp} precision="seconds" />}
        </span>
        {entry.level === null ? null : <span className="sr-only">{entry.level}</span>}
        <Summary entry={entry} needle={needle} wrap={wrap} />
        <Outcome entry={entry} />
      </Disclosure.Trigger>
      <Disclosure.Panel>
        <Detail entry={entry} wrap={wrap} />
      </Disclosure.Panel>
    </Disclosure.Root>
  );
}
