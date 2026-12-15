import { useState } from "react";

import { announce } from "./Announcer.tsx";
import { cn } from "./cn.ts";
import { toast } from "./Toaster.tsx";
import { Tooltip } from "./Tooltip.tsx";

const COPIED_MS = 1500;

/** A name set in running text that copies itself: click, then paste it where it is asked for. */
export function CopyChip({
  text,
  className,
}: {
  readonly text: string;
  readonly className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const fail = () =>
    toast("danger", "Could not copy to clipboard", "Select the name and type it instead.");
  const onClick = () => {
    if (typeof navigator === "undefined" || typeof navigator.clipboard?.writeText !== "function") {
      fail();
      return;
    }
    try {
      void navigator.clipboard.writeText(text).then(() => {
        setCopied(true);
        announce("Copied");
        setTimeout(() => setCopied(false), COPIED_MS);
      }, fail);
    } catch {
      fail();
    }
  };
  return (
    <Tooltip content={copied ? "Copied" : "Copy name"} className={cn("max-w-full", className)}>
      <button
        type="button"
        aria-label={`Copy ${text}`}
        data-copied={copied ? "" : undefined}
        className={cn(
          "inline-flex max-w-full copy-value items-center rounded-md border border-border bg-muted/50 px-1.5 py-px align-baseline font-mono text-xs text-foreground",
          "data-copied:border-success/40 data-copied:text-success-foreground forced-colors:data-copied:underline forced-colors:data-copied:outline-2 forced-colors:data-copied:outline-ring",
        )}
        onClick={onClick}
      >
        <span className="wrap-anywhere">{text}</span>
      </button>
    </Tooltip>
  );
}
