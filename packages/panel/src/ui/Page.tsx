import { useState, type ReactNode, type Ref } from "react";

import type { Up } from "../navigation/routes.ts";
import { useShell } from "../navigation/shell.ts";
import { cn } from "./cn.ts";
import { Imprime } from "./Imprime.tsx";
import { PushedSlotContext, ScreenHeader, type Artwork } from "./ScreenHeader.tsx";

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

function DeskHeader({
  title,
  eyebrow,
  description,
  icon,
  actions,
  artwork,
  headerClassName,
}: Omit<PageProps, "children">) {
  const printed = artwork !== undefined;
  const header = (
    <header
      className={cn(
        "flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between",
        printed && "min-h-22 px-6 py-4",
        headerClassName,
      )}
    >
      <div className="flex min-h-12 max-w-full min-w-0 items-center gap-3">
        {icon}
        <div className="min-w-0">
          {eyebrow === undefined ? null : (
            <div className="mb-1 flex min-w-0 items-center gap-1.5 text-xs wrap-anywhere text-muted-foreground">
              {eyebrow}
            </div>
          )}
          <ScreenHeading
            className={cn(
              "wrap-anywhere",
              printed ? "text-3xl leading-tight" : "text-xl leading-7",
            )}
          >
            {title}
          </ScreenHeading>
          {description === undefined ? null : (
            <div
              className={cn(
                "mt-0.5 flex min-h-5 min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-sm leading-5 wrap-anywhere tabular-nums",
                printed ? "text-foreground/85" : "text-muted-foreground",
              )}
            >
              {description}
            </div>
          )}
        </div>
      </div>
      {actions === undefined || actions === null ? null : (
        <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>
      )}
    </header>
  );
  return printed ? (
    <Imprime
      project={artwork === "workspace" ? undefined : artwork}
      className="rounded-xl ring-1 ring-foreground/10"
    >
      {header}
    </Imprime>
  ) : (
    header
  );
}

/**
 * Every screen shares one column, so nothing moves sideways between them: 100rem, past which a big
 * monitor only adds air. A form is easier to read at 46rem.
 */
const WIDTHS = { content: "max-w-400", form: "max-w-184" } as const;

interface PageProps {
  /** `undefined` while it loads. */
  readonly title: ReactNode;
  readonly eyebrow?: ReactNode;
  readonly icon?: ReactNode;
  readonly description?: ReactNode;
  /** A sentence on what the page holds: under the title, and on a phone above the content, as the header has one line. */
  readonly about?: string | undefined;
  readonly actions?: ReactNode;
  readonly headerClassName?: string;
  /** Whose print the header wears. The desktop prints it for Fleet and projects only. */
  readonly artwork?: "workspace" | Artwork;
  /** The screen above, for the phone's back button. */
  readonly up?: Up | null;
  /** The page's sections, as a `SectionNav`. Settings has none: the sidebar and the hub list its pages. */
  readonly nav?: ReactNode;
  readonly width?: keyof typeof WIDTHS;
  /** Whether the content is one `Pane`, which a phone gives the whole screen. */
  readonly pane?: boolean;
  /** Whose settings these are. Its colour tints their icons. */
  readonly scope?: "org" | "node" | "you" | undefined;
  /** Where the phone's shorter header differs: a one-line `meta`, and at most two round `actions`. */
  readonly phone?: {
    readonly title?: ReactNode;
    readonly meta?: ReactNode;
    readonly actions?: ReactNode;
    readonly artwork?: Artwork;
  };
  readonly children: ReactNode;
}

function PhoneHeader({
  title,
  eyebrow,
  description,
  artwork,
  up,
  nav,
  phone = {},
  pushed,
}: Omit<PageProps, "children"> & { readonly pushed: Ref<HTMLDivElement> }) {
  const print = "artwork" in phone ? phone.artwork : artwork === "workspace" ? undefined : artwork;
  return (
    <ScreenHeader
      title={
        title === undefined ? undefined : (
          <ScreenHeading className="truncate text-xl leading-6 [@media(height<31.25rem)]:text-base">
            {phone.title ?? title}
          </ScreenHeading>
        )
      }
      meta={phone.meta ?? description ?? eyebrow}
      artwork={print}
      up={up}
      actions={phone.actions}
      nav={nav}
      pushed={pushed}
    />
  );
}

/**
 * Every screen's frame: one header, its sections, then the content. The header and the sections keep
 * their place whatever width a section asks for. Keep the same child tree across rotations, including
 * dialogs and drafts inside the active pane.
 */
export function Page({
  width = "content",
  scope,
  pane = false,
  about,
  children,
  ...header
}: PageProps) {
  const mobile = useShell() === "phone";
  const [bar, setBar] = useState<HTMLElement | null>(null);
  const column = cn("mx-auto w-full min-w-0", WIDTHS[width]);
  return (
    <div
      data-panel-page=""
      data-scope={scope}
      className="flex w-full min-w-0 flex-1 flex-col desk:page-gap-7 desk:px-6 desk:pt-6 desk:pb-12"
    >
      {mobile ? (
        <PhoneHeader {...header} pushed={setBar} />
      ) : (
        <div className={cn("@container/page", column)}>
          <DeskHeader {...header} description={about ?? header.description} />
        </div>
      )}
      {mobile || header.nav === undefined ? null : <div className={column}>{header.nav}</div>}
      <div
        className={cn(
          column,
          "@container/page flex flex-1 flex-col desk:page-gap-7",
          !pane && "phone:gap-6 phone:page-gutter",
        )}
      >
        {mobile && about !== undefined ? (
          <p className="-mb-2 text-xs text-pretty text-muted-foreground">{about}</p>
        ) : null}
        <PushedSlotContext value={{ bar, up: header.up }}>{children}</PushedSlotContext>
      </div>
    </div>
  );
}
