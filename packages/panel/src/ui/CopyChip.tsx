import { Check, Copy } from "lucide-react";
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
        className={cn(
          "inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-muted/50 px-1.5 py-px align-baseline font-mono text-xs text-foreground transition-colors outline-none",
          "hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring",
          copied && "border-success/40 text-success-foreground",
        )}
        onClick={onClick}
      >
        <span className="wrap-anywhere">{text}</span>
        {copied ? (
          <>
            <Check aria-hidden className="size-3 shrink-0" />
            <span className="text-2xs">Copied</span>
          </>
        ) : (
          <Copy aria-hidden className="size-3 shrink-0 text-muted-foreground" />
        )}
      </button>
    </Tooltip>
  );
}
