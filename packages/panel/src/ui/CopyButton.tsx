import { Check, Copy } from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";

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
}: {
  readonly text: string;
  readonly what: string;
  readonly children?: ReactNode;
}) {
  const { copied, onClick } = useCopy(text, what);
  const glyph = <CopyMark copied={copied} />;
  return children === undefined ? (
    <Tooltip content={copied ? "Copied" : `Copy ${inSentence(what)}`}>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={`Copy ${inSentence(what)}`}
        className="text-muted-foreground"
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
        "flex min-w-0 copy-value items-center gap-1.5 rounded-md text-left",
        compact
          ? "min-h-6 max-w-md @xl:my-2"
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
        className="inline-flex size-6 shrink-0 cursor-copy items-center justify-center rounded focus-ring"
      >
        <CopyMark copied={copied} />
      </button>
    </label>
  );
}

/** Display a short label when needed, but always copy the entire value. Pass `hint={false}` to skip the tooltip. */
/** Keeps each dash with what follows it, so a wrapped `-XX:` flag never ends a line on its dash. */
const keepDashes = (text: string): ReactNode =>
  text.split(/((?<!-)-{1,2}[^\s-])/u).map((part, index) =>
    index % 2 === 1 ? (
      // oxlint-disable-next-line react/no-array-index-key -- parts of one fixed string, in order.
      <span key={index} className="whitespace-nowrap">
        {part}
      </span>
    ) : (
      part
    ),
  );

export function CopyableValue({
  text,
  what,
  shown = text,
  hint,
  truncate = false,
  wrap,
  className,
}: {
  readonly text: string;
  readonly what: string;
  readonly shown?: ReactNode;
  readonly hint?: ReactNode;
  readonly truncate?: boolean;
  /** Wraps like prose, breaking long tokens anywhere, and keeps line breaks. Clamped shows three lines. */
  readonly wrap?: "clamped" | "full" | undefined;
  readonly className?: string | undefined;
}) {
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
          "inline-flex min-h-6 max-w-full min-w-0 copy-value items-center rounded-md text-left font-mono text-xs",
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
            wrap === undefined
              ? truncate
                ? "truncate"
                : "break-all"
              : "wrap-anywhere whitespace-pre-wrap",
            wrap === "clamped" && "line-clamp-3",
          )}
        >
          {wrap !== undefined && shown === text ? keepDashes(text) : shown}
        </span>
      </button>
    </Tooltip>
  );
}
