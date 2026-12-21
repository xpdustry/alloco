import type { ReactNode } from "react";

import { cn } from "./cn.ts";

let pendingFocus: { readonly from: Element | null } | null = null;

const takeFocus = (heading: HTMLElement) => heading.focus({ preventScroll: true });

/**
 * Moves focus to a new screen's heading, or to the next one to mount while the screen loads,
 * unless focus has meanwhile landed in the screen (an autofocused field) or moved on.
 */
export const focusPageHeading = (screen: HTMLElement) => {
  const from = document.activeElement;
  const heading = screen.querySelector<HTMLElement>("h1[data-page-heading]");
  pendingFocus = heading === null ? { from } : null;
  if (heading !== null && (from === null || !screen.contains(from))) takeFocus(heading);
};

const claimFocus = (heading: HTMLHeadingElement | null) => {
  if (heading === null || pendingFocus === null) return;
  const { from } = pendingFocus;
  pendingFocus = null;
  const now = document.activeElement;
  if (now === from || now === null || now === document.body) takeFocus(heading);
};

/** Outside a route change (a first load, or a screen without the Shell), takes focus unless something holds it. */
const claimOnMount = (heading: HTMLHeadingElement | null) => {
  if (heading === null) return;
  if (pendingFocus !== null) {
    claimFocus(heading);
    return;
  }
  const now = document.activeElement;
  if (now === null || now === document.body) takeFocus(heading);
};

/** Only screens outside the shell should take focus on initial load. The shell has a skip link. */
export function ScreenHeading({
  standalone = false,
  className,
  children,
}: {
  readonly standalone?: boolean;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <h1
      ref={standalone ? claimOnMount : claimFocus}
      tabIndex={-1}
      data-page-heading
      className={cn("font-heading tracking-heading outline-none", className)}
    >
      {children}
    </h1>
  );
}

function Heading({
  title,
  eyebrow,
  description,
  icon,
}: {
  readonly title: ReactNode;
  readonly eyebrow: ReactNode;
  readonly description: ReactNode;
  readonly icon: ReactNode;
}) {
  return (
    <div className="flex min-h-12 max-w-full min-w-0 items-center gap-3">
      {icon}
      <div className="min-w-0">
        {eyebrow === undefined ? null : (
          <div className="mb-1 flex min-w-0 items-center gap-1.5 text-xs wrap-anywhere text-muted-foreground">
            {eyebrow}
          </div>
        )}
        <h1
          ref={claimFocus}
          tabIndex={-1}
          data-page-heading
          className="text-xl leading-7 font-heading tracking-heading wrap-anywhere outline-none"
        >
          {title}
        </h1>
        {description === undefined ? null : (
          <div className="mt-0.5 flex min-h-5 min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-sm leading-5 wrap-anywhere text-muted-foreground tabular-nums">
            {description}
          </div>
        )}
      </div>
    </div>
  );
}

/** Keep the same child tree across rotations, including dialogs and drafts inside the active pane. */
export function Page({
  compactHeader,
  title,
  headerClassName,
  eyebrow,
  description,
  icon,
  actions,
  children,
}: {
  readonly title: ReactNode;
  readonly compactHeader?: ReactNode;
  readonly headerClassName?: string;
  readonly eyebrow?: ReactNode;
  readonly icon?: ReactNode;
  readonly description?: ReactNode;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div
      data-panel-page
      className={cn(
        "@container/page mx-auto flex w-full max-w-384 min-w-0 flex-1 flex-col",
        !compactHeader && "gap-2 pb-6 desk:page-gap-6 desk:px-6 desk:pt-6 desk:pb-12",
      )}
    >
      {compactHeader || (
        <header
          className={cn(
            "flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between phone:gap-2 phone:px-4 phone:pt-safe-3 phone:pb-1",
            headerClassName,
          )}
        >
          <Heading title={title} eyebrow={eyebrow} description={description} icon={icon} />
          {actions === undefined ? null : (
            <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>
          )}
        </header>
      )}
      {children}
    </div>
  );
}
