import { Check, ChevronDown, Copy } from "lucide-react";
import { useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

import { Button } from "./Button.tsx";
import { cn } from "./cn.ts";
import { toast } from "./Toaster.tsx";
import { Tooltip } from "./Tooltip.tsx";

const COPIED_MS = 1200;

const inSentence = (what: string) =>
  /^\p{Lu}\p{Ll}/u.test(what) ? what.charAt(0).toLowerCase() + what.slice(1) : what;

export const copy = async (
  text: string,
  what: string,
  onCopied: () => void,
  fallback?: () => void,
) => {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    fallback?.();
    toast("danger", "Could not copy to clipboard", `Copy the ${inSentence(what)} manually.`);
    return;
  }
  onCopied();
  toast("success", `${what} copied`);
};

export const useCopy = (text: string, what: string, fallback?: () => void) => {
  // A shared volume can switch paths while the clipboard write is pending.
  const [copied, setCopied] = useState<string>();
  const reset = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const onClick = () =>
    void copy(
      text,
      what,
      () => {
        clearTimeout(reset.current);
        setCopied(text);
        reset.current = setTimeout(() => setCopied(undefined), COPIED_MS);
      },
      fallback,
    );
  return { copied: copied === text, onClick };
};

/** Icon for dedicated copy buttons; swaps to a check briefly after copying. */
export function CopyMark({
  copied,
  className,
}: {
  readonly copied: boolean;
  readonly className?: string;
}) {
  const Glyph = copied ? Check : Copy;
  return (
    <Glyph
      aria-hidden
      data-slot={copied ? "copy-check" : "copy-icon"}
      className={cn(
        "size-3.5 shrink-0",
        copied ? "text-success-foreground" : "text-muted-foreground",
        className,
      )}
    />
  );
}

export function CopyButton({
  text,
  what,
  children,
  fallback,
  className,
}: {
  readonly className?: string;
  readonly text: string;
  readonly what: string;
  readonly children?: ReactNode;
  readonly fallback?: () => void;
}) {
  const { copied, onClick } = useCopy(text, what, fallback);
  const glyph = <CopyMark copied={copied} />;
  return children === undefined ? (
    <Tooltip content={copied ? "Copied" : `Copy ${inSentence(what)}`}>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={`Copy ${inSentence(what)}`}
        className={cn("text-muted-foreground", className)}
        onClick={onClick}
      >
        {glyph}
      </Button>
    </Tooltip>
  ) : (
    <Button type="button" size="sm" onClick={onClick}>
      {glyph}
      {children}
    </Button>
  );
}

export function CopyableId({ id, what = "ID" }: { readonly id: string; readonly what?: string }) {
  return <CopyableValue text={id} what={what} truncate />;
}

/** One-time links and revealed secrets stay selectable outside the button, with no tooltip. */
export function CopyField({
  text,
  what,
  compact = false,
}: {
  readonly text: string;
  readonly what: string;
  readonly compact?: boolean;
}) {
  const value = useRef<HTMLElement>(null);
  const { copied, onClick } = useCopy(text, what, () => {
    // The value may have changed or been hidden during the clipboard request.
    if (value.current?.textContent === text)
      window.getSelection()?.selectAllChildren(value.current);
  });
  const valueId = useId();
  const buttonId = useId();
  return (
    <label
      htmlFor={buttonId}
      className={cn(
        "copy-value flex min-w-0 items-center gap-1.5 rounded-md text-left",
        compact
          ? "min-h-6 max-w-md @xl:my-2 pointer-coarse:min-h-11"
          : "w-full gap-2 border border-border bg-background p-2",
      )}
    >
      <code
        ref={value}
        id={valueId}
        className="max-h-40 min-w-0 flex-1 overflow-y-auto font-mono text-xs break-all whitespace-pre-wrap select-text"
      >
        {text}
      </code>
      <button
        type="button"
        id={buttonId}
        aria-label={`Copy ${compact ? what : inSentence(what)}`}
        aria-describedby={valueId}
        onClick={onClick}
        className="touch-target inline-flex size-6 shrink-0 cursor-copy items-center justify-center rounded focus-ring"
      >
        <CopyMark copied={copied} />
      </button>
    </label>
  );
}

/** Keep each flag together if it fits. A flag longer than the cell can still break inside it. */
const keepFlags = (text: string): ReactNode =>
  text.split(/((?<!\S)-{1,2}[^\s-]\S*)/u).map((part, index) =>
    index % 2 === 1 ? (
      // oxlint-disable-next-line react/no-array-index-key -- parts of one fixed string, in order.
      <span key={index} className="inline-block max-w-full align-top">
        {part}
      </span>
    ) : (
      part
    ),
  );

interface ValueProps {
  readonly text: string;
  readonly what: string;
  readonly shown?: ReactNode;
  readonly hint?: ReactNode;
  /** How `text` reads where it copies differently. Cut, it unfolds like plain text. */
  readonly line?: string;
  readonly truncate?: boolean;
  readonly className?: string | undefined;
}

/** Only plain truncated text unfolds. Custom labels (paths, shortened digests) keep their own layout. */
export function CopyableValue(props: ValueProps) {
  return props.truncate && props.shown === undefined ? (
    <MeasuredValue {...props} />
  ) : (
    <CopyLabel {...props} />
  );
}

function MeasuredValue(props: ValueProps) {
  const { text, line = text } = props;
  const [box, ref] = useState<HTMLSpanElement | null>(null);
  const clipped = useSyncExternalStore(
    (notify) => {
      if (!box) return () => {};
      const observer = new ResizeObserver(notify);
      observer.observe(box);
      return () => observer.disconnect();
    },
    () => {
      const preview = box?.querySelector<HTMLElement>("[data-slot=copy-text]");
      // Compare with the whole slot so showing the extra controls cannot keep a fitting value clipped.
      return !!box && !!preview && (preview.scrollWidth > box.clientWidth || /[\r\n]/u.test(line));
    },
  );
  return (
    <span ref={ref} className="inline-flex max-w-full min-w-0 items-center gap-1 align-middle">
      {clipped ? <ExpandableValue {...props} /> : <CopyLabel {...props} shown={line} />}
    </span>
  );
}

function ExpandableValue({ text, what, line = text, className }: ValueProps) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const full = useRef<HTMLSpanElement>(null);
  const selectFullValue = () => {
    if (!full.current) return;
    setOpen(true);
    full.current.style.setProperty("-webkit-user-select", "text");
    window.getSelection()?.selectAllChildren(full.current);
  };
  return (
    <>
      <button
        type="button"
        aria-label={`${open ? "Collapse" : "Expand"} ${inSentence(what)}`}
        aria-expanded={open}
        aria-describedby={id}
        onClick={() => setOpen(!open)}
        className={cn(
          "touch-target flex min-h-6 min-w-0 flex-1 items-center gap-1 rounded-md py-1 text-left font-mono text-xs focus-ring hover:bg-muted pointer-coarse:min-h-11 phone:py-3",
          className,
        )}
      >
        <span className="value-disclosure">
          <span
            data-slot="copy-text"
            aria-hidden="true"
            className="absolute inset-x-0 top-0 truncate whitespace-pre select-none"
          >
            {line}
          </span>
          <span
            ref={full}
            id={id}
            // Selected whole, as when the clipboard is refused, it copies what the button would.
            onCopy={(event) => {
              const picked = window.getSelection()?.toString() ?? "";
              if (line === text || picked.length < line.length) return;
              event.preventDefault();
              event.clipboardData.setData("text/plain", text);
            }}
            className="min-h-4 overflow-hidden wrap-anywhere whitespace-pre-wrap select-text"
          >
            {keepFlags(line)}
          </span>
        </span>
        <ChevronDown
          aria-hidden
          className={cn(
            "size-4 shrink-0 text-muted-foreground motion-safe:transition-transform motion-safe:duration-300",
            open && "rotate-180",
          )}
        />
      </button>
      {/* In a narrow row the copy glyph sits under the row's menu: with a mouse, centre it below that larger button. */}
      <CopyButton
        text={text}
        what={what}
        fallback={selectFullValue}
        className="phone:pointer-fine:mr-0.5"
      />
    </>
  );
}

function CopyLabel({ text, what, shown = text, hint, truncate, className }: ValueProps) {
  const value = useRef<HTMLSpanElement>(null);
  // A press copies, so it selects nothing unless that fails and leaves copying to the person.
  const { copied, onClick } = useCopy(text, what, () => {
    if (value.current === null) return;
    value.current.style.setProperty("-webkit-user-select", "text");
    window.getSelection()?.selectAllChildren(value.current);
  });
  const valueId = useId();
  const tip = hint ?? (truncate && text.length <= 256 ? text : `Copy ${inSentence(what)}`);
  return (
    <Tooltip
      content={hint === false ? null : copied ? "Copied" : tip}
      className="max-w-full min-w-0"
    >
      <button
        type="button"
        aria-label={`Copy ${inSentence(what)}`}
        aria-describedby={valueId}
        data-copied={copied ? "" : undefined}
        onClick={onClick}
        className={cn(
          "copy-value inline-flex min-h-6 max-w-full min-w-0 items-center rounded-md text-left font-mono text-xs",
          className,
          "data-copied:text-success-foreground",
        )}
      >
        <span
          ref={value}
          id={valueId}
          onCopy={
            shown === text
              ? undefined
              : (event) => {
                  event.preventDefault();
                  event.clipboardData.setData("text/plain", text);
                }
          }
          data-slot="copy-text"
          className={cn(
            "min-w-0 select-text pointer-coarse:select-none",
            truncate ? "truncate" : "break-all",
            truncate && shown === text && "whitespace-pre",
          )}
        >
          {shown}
        </span>
      </button>
    </Tooltip>
  );
}
