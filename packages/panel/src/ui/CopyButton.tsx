import { Check, Copy } from "lucide-react";
import { useState, type ReactNode } from "react";

import { Button } from "./Button.tsx";
import { toast } from "./Toaster.tsx";
import { Tooltip } from "./Tooltip.tsx";

const COPIED_MS = 1200;

const inSentence = (what: string) =>
  /^\p{Lu}\p{Ll}/u.test(what) ? what.charAt(0).toLowerCase() + what.slice(1) : what;

export const copy = (text: string, what: string, onCopied: () => void) =>
  navigator.clipboard.writeText(text).then(
    () => {
      onCopied();
      toast("success", `${what} copied`);
    },
    () =>
      toast(
        "danger",
        "Could not copy to clipboard",
        `Select the ${inSentence(what)} and copy it manually.`,
      ),
  );

export function CopyButton({
  text,
  what,
  children,
}: {
  readonly text: string;
  readonly what: string;
  readonly children?: ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const onClick = () =>
    void copy(text, what, () => {
      setCopied(true);
      setTimeout(() => setCopied(false), COPIED_MS);
    });
  const glyph = copied ? <Check /> : <Copy />;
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
  return (
    <span className="inline-flex max-w-full min-w-0 items-center gap-0.5">
      <Tooltip content={id} className="min-w-0">
        <span className="truncate font-mono text-xs">{id}</span>
      </Tooltip>
      <CopyButton text={id} what={what} />
    </span>
  );
}
