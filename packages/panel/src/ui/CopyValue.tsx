/**
 * The one way the panel copies: a value and its glyph are a single button, and a value without a
 * glyph does not copy. The lint rule `panel-copy-value` keeps the clipboard and this look in this file.
 */
import { Check, ChevronDown, Copy } from "lucide-react";
import {
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ClipboardEvent,
  type MouseEvent,
  type MouseEventHandler,
  type PointerEventHandler,
  type ReactNode,
  type Ref,
} from "react";

import { Button } from "./Button.tsx";
import { cn } from "./cn.ts";
import { Tooltip, TooltipContent, TooltipTrigger } from "./shadcn/tooltip.tsx";
import { toast } from "./Toaster.tsx";

const COPIED_MS = 1200;

const inSentence = (what: string) =>
  /^\p{Lu}\p{Ll}/u.test(what) ? what.charAt(0).toLowerCase() + what.slice(1) : what;

/** For menu entries and buttons that name what they copy. Show a value with `CopyValue`. */
export const copy = async (
  text: string,
  what: string,
  onCopied?: () => void,
  onRefused?: () => void,
) => {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    onRefused?.();
    toast("danger", "Could not copy to clipboard", `Copy the ${inSentence(what)} manually.`);
    return;
  }
  onCopied?.();
  toast("success", `${what} copied`);
};

const useCopy = (text: string, what: string, onRefused?: () => void) => {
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
      onRefused,
    );
  return { copied: copied === text, onClick };
};

function CopyGlyph({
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
      className={cn("shrink-0", copied && "text-success-foreground", className)}
    />
  );
}

/** A button that names what it copies, for text the page does not show as one value. */
export function CopyAction({ text, what }: { readonly text: string; readonly what: string }) {
  const { copied, onClick } = useCopy(text, what);
  return (
    <Button type="button" variant="ghost" size="xs" onClick={onClick}>
      <CopyGlyph copied={copied} />
      Copy {inSentence(what)}
    </Button>
  );
}

/** The look and the hit area of everything that copies. `CopyValue` fills it for a plain value. */
export function CopyTarget({
  copied,
  framed = false,
  className,
  children,
  ...props
}: {
  readonly "aria-label": string;
  readonly "aria-describedby"?: string | undefined;
  readonly "aria-description"?: string | undefined;
  readonly ref?: Ref<HTMLButtonElement>;
  readonly copied: boolean;
  readonly framed?: boolean;
  readonly disabled?: boolean;
  readonly onPointerDown?: PointerEventHandler;
  readonly onClick: MouseEventHandler;
  readonly className?: string | undefined;
  /** What it copies, or nothing beside a field that already shows it. */
  readonly children?: ReactNode;
}) {
  return (
    <button
      {...props}
      type="button"
      // Its tooltip would otherwise name the slot.
      data-slot="copy-value"
      data-copied={copied ? "" : undefined}
      data-framed={framed ? "" : undefined}
      className={cn("group/copy copy-value", className)}
    >
      {children}
      <CopyGlyph
        copied={copied}
        className={cn(
          "mt-0.5 size-3",
          !copied &&
            "text-muted-foreground/75 group-hover/copy:text-foreground group-focus-visible/copy:text-foreground",
        )}
      />
    </button>
  );
}

/** The glyph alone, inside a field that already shows the value it copies. */
export function CopyBeside({ text, what }: { readonly text: string; readonly what: string }) {
  const button = useRef<HTMLButtonElement>(null);
  const { copied, onClick } = useCopy(text, what, () =>
    button.current?.closest("[data-slot=input-group]")?.querySelector("input")?.select(),
  );
  return (
    <CopyTarget
      ref={button}
      aria-label={`Copy ${inSentence(what)}`}
      copied={copied}
      onClick={onClick}
    />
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

const isCut = (node: HTMLElement) =>
  [node, ...node.querySelectorAll<HTMLElement>("*")].some(
    (each) => each.scrollWidth > each.clientWidth && getComputedStyle(each).overflowX === "hidden",
  );

interface CopyValueProps {
  readonly text: string;
  readonly what: string;
  /** How the value reads where that differs from what it copies: a short digest, a path's two parts. */
  readonly shown?: ReactNode;
  /** Its kind, in front of the text. */
  readonly icon?: ReactNode;
  /** What the colour of its icon warns of, for the tooltip. */
  readonly note?: string | undefined;
  /** Replaces "Copy the …" where several values of one kind sit together. */
  readonly label?: string;
  /**
   * A value too long for its place is cut before its glyph. `unfold` adds a chevron that shows the
   * rest in place. `wrap` never cuts: for a secret, or a name someone must read in full. `frame`
   * wraps too, in a field's frame: for what is shown only once.
   */
  readonly long?: "cut" | "unfold" | "wrap" | "frame";
  readonly className?: string | undefined;
}

export function CopyValue({ long = "cut", ...props }: CopyValueProps) {
  return long === "unfold" ? <Unfolding {...props} /> : <Value {...props} long={long} />;
}

interface Point {
  readonly x: number;
  readonly y: number;
}

/** Whether a press was a drag over the text: someone who picks a part of it wants that part. */
const picksPart = (press: MouseEvent, from: Point, value: HTMLElement | null) => {
  const selection = window.getSelection();
  return (
    press.detail > 0 &&
    Math.hypot(press.clientX - from.x, press.clientY - from.y) > 3 &&
    value !== null &&
    selection?.isCollapsed === false &&
    selection.containsNode(value, true)
  );
};

const selectWhole = (value: HTMLElement) => {
  value.style.setProperty("-webkit-user-select", "text");
  window.getSelection()?.selectAllChildren(value);
};

function ValueTip({
  text,
  note,
}: {
  readonly text: string | null;
  readonly note?: string | undefined;
}) {
  return (
    <TooltipContent className="flex-col items-start gap-0.5">
      {text === null ? null : (
        <span className="line-clamp-6 font-mono whitespace-pre-wrap">{text}</span>
      )}
      {note === undefined ? null : <span className="text-muted-foreground">{note}</span>}
    </TooltipContent>
  );
}

interface Fold {
  readonly clipped: boolean;
  readonly open: boolean;
  readonly onOpen: () => void;
}

function ValueText({
  ref,
  id,
  text,
  shown,
  wraps,
  fold,
}: {
  readonly ref: Ref<HTMLSpanElement>;
  readonly id: string;
  readonly text: string;
  readonly shown: ReactNode;
  readonly wraps: boolean;
  readonly fold: Fold | undefined;
}) {
  // Selected whole, as when the clipboard is refused, it copies what a press would.
  const onCopy = (event: ClipboardEvent<HTMLSpanElement>) => {
    const picked = window.getSelection()?.toString() ?? "";
    if (shown === text || picked.length < event.currentTarget.innerText.length) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", text);
  };
  const whole = typeof shown === "string" ? keepFlags(shown) : shown;
  if (fold?.clipped === true) {
    return (
      <span className="value-disclosure" data-open={fold.open || undefined}>
        <span
          aria-hidden
          data-slot="copy-preview"
          className="absolute inset-x-0 top-0 truncate whitespace-pre select-none"
        >
          {shown}
        </span>
        <span
          ref={ref}
          id={id}
          data-slot="copy-text"
          onCopy={onCopy}
          className="overflow-hidden wrap-anywhere whitespace-pre-wrap select-text"
        >
          {whole}
        </span>
      </span>
    );
  }
  return (
    <span
      ref={ref}
      id={id}
      data-slot="copy-text"
      onCopy={onCopy}
      className={cn(
        "min-w-0 select-text pointer-coarse:select-none",
        wraps
          ? "max-h-40 overflow-y-auto wrap-anywhere whitespace-pre-wrap"
          : "truncate whitespace-pre",
      )}
    >
      {wraps ? whole : shown}
    </span>
  );
}

function Value({
  text,
  what,
  shown = text,
  icon,
  note,
  label,
  long,
  fold,
  className,
}: CopyValueProps & { readonly fold?: Fold }) {
  const value = useRef<HTMLSpanElement>(null);
  const pressedAt = useRef<Point>({ x: 0, y: 0 });
  const [cut, setCut] = useState(false);
  // A press copies, so it selects nothing unless that fails and leaves copying to the person.
  const { copied, onClick } = useCopy(text, what, () => {
    // The value may have changed or been hidden during the clipboard request.
    if (value.current === null || (shown === text && value.current.textContent !== text)) return;
    fold?.onOpen();
    selectWhole(value.current);
  });
  const valueId = useId();
  const wraps = long === "wrap" || long === "frame";
  const full = (cut && fold?.open !== true) || (typeof shown === "string" && shown !== text);
  // Wrapped, a value is whole on the page, and a secret must not appear anywhere else.
  const tip = !wraps && (full || note !== undefined);
  return (
    <Tooltip
      onOpenChange={(open, details) => {
        if (!open || value.current === null) return;
        const nowCut = fold?.clipped ?? isCut(value.current);
        setCut(nowCut);
        if (!tip && !nowCut) details.cancel();
      }}
    >
      <TooltipTrigger
        render={
          <CopyTarget
            aria-label={label ?? `Copy ${inSentence(what)}`}
            aria-describedby={label === undefined ? valueId : undefined}
            aria-description={note}
            copied={copied}
            framed={long === "frame"}
            onPointerDown={(press) => {
              pressedAt.current = { x: press.clientX, y: press.clientY };
            }}
            onClick={(press) => {
              if (!picksPart(press, pressedAt.current, value.current)) onClick();
            }}
            className={className}
          />
        }
      >
        {icon}
        <ValueText ref={value} id={valueId} text={text} shown={shown} wraps={wraps} fold={fold} />
      </TooltipTrigger>
      {tip ? <ValueTip text={full ? text : null} note={note} /> : null}
    </Tooltip>
  );
}

const px = (length: string) => Number.parseFloat(length) || 0;

function Unfolding(props: CopyValueProps) {
  const { text, what, shown = text } = props;
  const [box, ref] = useState<HTMLSpanElement | null>(null);
  const [open, setOpen] = useState(false);
  const clipped = useSyncExternalStore(
    (notify) => {
      if (!box) return () => {};
      const observer = new ResizeObserver(notify);
      observer.observe(box);
      return () => observer.disconnect();
    },
    () => {
      const line = box?.querySelector("[data-slot=copy-preview], [data-slot=copy-text]");
      const button = line?.closest("button");
      const glyph = button?.querySelector(":scope > svg:last-child");
      if (!box || !line || !button || !glyph) return false;
      if (typeof shown === "string" && /[\r\n]/u.test(shown)) return true;
      const rest = px(getComputedStyle(glyph).width) + px(getComputedStyle(button).columnGap);
      // Against the whole box, so the chevron cannot keep a value cut that fits without it.
      return line.scrollWidth + rest > box.clientWidth + 1;
    },
  );
  return (
    <span ref={ref} className="inline-flex max-w-full min-w-0 items-start align-middle">
      <Value {...props} fold={{ clipped, open, onOpen: () => setOpen(true) }} />
      {clipped ? (
        <button
          type="button"
          aria-label={`${open ? "Collapse" : "Expand"} ${inSentence(what)}`}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="copy-unfold"
        >
          <ChevronDown
            aria-hidden
            className={cn(
              "size-3.5 motion-safe:transition-transform motion-safe:duration-300",
              open && "rotate-180",
            )}
          />
        </button>
      ) : null}
    </span>
  );
}
