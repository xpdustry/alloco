import type { ComponentProps, ReactNode } from "react";

import { Button } from "./Button.tsx";
import { cn } from "./cn.ts";
import { Icon, type IconName } from "./Icons.tsx";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "./reui/alert.tsx";
import { Spinner } from "./shadcn/spinner.tsx";

type CalloutTone = "note" | "info" | "success" | "warning" | "danger";

/** Each tone keeps its own shape, so the meaning survives without colour. */
const TONES = {
  note: { variant: "note", icon: "hint" },
  info: { variant: "info", icon: "info" },
  success: { variant: "success", icon: "success" },
  warning: { variant: "warning", icon: "alert" },
  danger: { variant: "destructive", icon: "error" },
} as const satisfies Record<CalloutTone, { readonly variant: string; readonly icon: IconName }>;

type CalloutProps = Omit<ComponentProps<"div">, "title" | "role"> & {
  /** Pick by meaning: a neutral note, news, a good outcome, a risk to weigh, or a failure. */
  readonly tone?: CalloutTone;
  /** Replaces the tone's icon; `null` leaves it out. */
  readonly icon?: IconName | null;
  /** Work under way: a spinner takes the icon's place, past the usual grace. */
  readonly busy?: boolean;
  readonly title?: ReactNode;
  /** Buttons for what to do next, at their usual sizes. */
  readonly actions?: ReactNode;
  readonly onDismiss?: () => void;
  readonly dismissLabel?: string;
  /** One wrapping line for cards, rows and fields, with the actions at its end. */
  readonly inline?: boolean;
  /**
   * A failure that an action just raised interrupts assistive technology (`role="alert"`).
   * Everything else, including a failure that was already there, waits its turn (`role="status"`).
   */
  readonly raised?: boolean;
};

const hasContent = (node: ReactNode) => node !== undefined && node !== null && node !== false;

function Glyph({
  tone,
  icon,
  busy,
  inline,
}: {
  readonly tone: CalloutTone;
  readonly icon: IconName | null | undefined;
  readonly busy: boolean;
  readonly inline: boolean;
}) {
  // 14px beside a 16px inline line, 18px beside a block title.
  const size = inline ? "size-3.5" : "size-4.5";
  if (busy) return <Spinner role="presentation" className={size} />;
  if (icon === null) return null;
  return <Icon name={icon ?? TONES[tone].icon} className={size} />;
}

/** Like every icon button: 36px paint and a 44px hit area on touch, compact with a mouse. */
function Dismiss({
  label,
  inline,
  onDismiss,
}: {
  readonly label: string;
  readonly inline: boolean;
  readonly onDismiss: () => void;
}) {
  return (
    <span
      data-slot="alert-dismiss"
      className={cn("flex shrink-0", inline ? "-my-1 -mr-1.5" : "-mr-2")}
    >
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label={label}
        className="text-muted-foreground hover:text-foreground"
        onClick={onDismiss}
      >
        <Icon name="close" />
      </Button>
    </span>
  );
}

function Text({
  title,
  inline,
  children,
}: {
  readonly title: ReactNode;
  readonly inline: boolean;
  readonly children: ReactNode;
}) {
  const titled = title !== undefined;
  const body = hasContent(children);
  if (inline) {
    return (
      <div className="min-w-0 flex-1 wrap-anywhere">
        {titled ? (
          <span data-slot="alert-title" className="font-semibold">
            {title}
          </span>
        ) : null}
        {titled && body ? " " : null}
        {children}
      </div>
    );
  }
  return (
    <>
      {titled ? <AlertTitle>{title}</AlertTitle> : null}
      {body ? <AlertDescription>{children}</AlertDescription> : null}
    </>
  );
}

/** The icon and the text as one, so the icon stays on the text's first line however the actions go. */
function Lead({ inline, children }: { readonly inline: boolean; readonly children: ReactNode }) {
  return (
    <div
      data-slot="alert-lead"
      className={inline ? "flex min-w-0 flex-1 basis-48 items-start gap-2" : undefined}
    >
      {children}
    </div>
  );
}

/** A note, hint, warning or failure set apart from the content around it. */
export function Callout({
  tone = "note",
  icon,
  busy = false,
  title,
  actions,
  onDismiss,
  dismissLabel = "Dismiss",
  inline = false,
  raised = false,
  className,
  children,
  ...props
}: CalloutProps) {
  return (
    <Alert
      variant={TONES[tone].variant}
      layout={inline ? "inline" : "block"}
      role={raised && tone === "danger" ? "alert" : "status"}
      className={className}
      {...props}
    >
      <Lead inline={inline}>
        <Glyph tone={tone} icon={icon} busy={busy} inline={inline} />
        <Text title={title} inline={inline}>
          {children}
        </Text>
      </Lead>
      {actions === undefined ? null : <AlertAction>{actions}</AlertAction>}
      {onDismiss === undefined ? null : (
        <Dismiss label={dismissLabel} inline={inline} onDismiss={onDismiss} />
      )}
    </Alert>
  );
}
