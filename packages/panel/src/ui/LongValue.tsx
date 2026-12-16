import { useState, useSyncExternalStore } from "react";

import { Button } from "./Button.tsx";
import { CopyableValue } from "./CopyButton.tsx";

/** Lines a long value shows until it is opened. */
const CLAMPED_LINES = 3;

/** Whether a value's text needs more lines than a clamped value shows, at its current width. */
const overflows = (text: HTMLElement) => {
  const style = getComputedStyle(text);
  const line = Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.2 || 16;
  return Math.round(text.scrollHeight / line) > CLAMPED_LINES;
};

/** Follows whether the copyable text inside needs more lines than it shows clamped. */
const useOverflow = () => {
  const [element, ref] = useState<HTMLElement | null>(null);
  const over = useSyncExternalStore(
    (notify) => {
      if (element === null) return () => {};
      const observer = new ResizeObserver(notify);
      observer.observe(element);
      return () => observer.disconnect();
    },
    () => {
      const text = element?.querySelector<HTMLElement>("[data-slot=copy-text]");
      return text !== null && text !== undefined && overflows(text);
    },
  );
  return { ref, over };
};

/** Wraps up to three lines, with the rest a press away. Pressing the text still copies all of it. */
export function LongValue({
  text,
  name,
  what,
  className,
}: {
  readonly text: string;
  /** Names the value on its Show more button, among others like it. */
  readonly name: string;
  readonly what: string;
  readonly className?: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  const { ref, over } = useOverflow();
  return (
    <div ref={ref} className="flex min-w-0 flex-col items-start">
      <CopyableValue
        className={className}
        text={text}
        what={what}
        wrap={open ? "full" : "clamped"}
      />
      {over ? (
        <Button
          variant="link"
          size="xs"
          className="h-auto px-0 py-0.5 text-muted-foreground hover:text-foreground max-md:min-h-9"
          aria-expanded={open}
          aria-label={`${open ? "Show less" : "Show more"} of ${name}`}
          onClick={() => setOpen(!open)}
        >
          {open ? "Show less" : "Show more"}
        </Button>
      ) : null}
    </div>
  );
}
