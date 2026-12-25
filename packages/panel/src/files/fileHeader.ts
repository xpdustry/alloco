import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { Button } from "../ui/Button.ts";
import { PaneBar } from "../ui/Card.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { FileName } from "../ui/FileName.ts";
import { Icon } from "../ui/Icons.ts";
import type { Artwork } from "../ui/Imprime.ts";
import { ScreenHeader, type Up } from "../ui/Page.ts";
import { ToolbarToggle } from "../ui/ToolbarToggle.ts";
import { nameOf, parentOf } from "./filePaths.ts";

export interface FileFrame {
  readonly path: string;
  readonly phone: boolean;
  /** Where a phone's Back leads. */
  readonly up: Up | null;
  readonly artwork: Artwork | null;
}

/** An open file has a phone's header to itself: `styles/screenHeader.css` hides the page's own. */
export const FileHeader = <
  M,
  const B extends View.Children<M>,
  const A extends View.Children<M>,
  const P extends View.Children<M>,
>(
  h: Html.H<M>,
  { path, phone, up, artwork }: FileFrame,
  options: {
    readonly unsaved?: boolean;
    readonly readOnly?: boolean;
    readonly back: B;
    readonly actions: A;
    /** At most two round controls. */
    readonly phoneActions: P;
    readonly onClose: M;
  },
) => {
  const name = nameOf(path) || path;
  if (!phone)
    return PaneBar(h, "@container gap-1")
      .key("file-bar")
      .children(
        options.back,
        h.div.class("min-w-0 flex-1 pr-1").children(
          CopyValue(h, {
            key: "path",
            props: { text: path, what: "File path", path: "line", look: "items-center" },
          }),
        ),
        h.div.class("flex shrink-0 toolbar-icons").children(
          options.actions,
          Button(h, {
            variant: "ghost",
            size: "toolbar-icon",
            label: "Close file",
            onPress: options.onClose,
            children: [Icon(h, "close")],
          }),
        ),
      );
  return ScreenHeader(h, {
    title: name,
    ...(up === null ? {} : { up }),
    ...(artwork === null ? {} : { artwork }),
    heading: [FileName(h, name)],
    beside: [
      h.span
        .class("shrink-0 empty:hidden")
        .attr("role", "status")
        .children(
          options.unsaved === true
            ? [
                h.span
                  .key("dot")
                  .class("block size-2 rounded-full bg-warning-foreground")
                  .attr("aria-hidden", "true"),
                h.span.key("words").class("sr-only").children("Unsaved changes"),
              ]
            : [],
        ),
    ],
    meta: [
      options.readOnly === true
        ? h.span
            .key("read-only")
            .class("contents")
            .children(Icon(h, "lock", "size-3"), h.span.class("sr-only").children("Read-only"))
        : null,
      CopyValue(h, {
        key: "path",
        props: { text: path, what: "File path", shown: parentOf(path), long: "cut-start" },
      }),
    ],
    actions: options.phoneActions,
  })
    .key("file-bar")
    .attr("data-file-bar", "");
};

export const PinToggleButton = <M>(h: Html.H<M>, pinned: boolean, onPress: M) =>
  ToolbarToggle(h, {
    key: "pin",
    props: {
      label: pinned ? "Unpin file" : "Pin file",
      tip: `${pinned ? "Unpin file" : "Pin file"}. Saved to your account.`,
      icon: pinned ? "pinOff" : "pin",
      pressed: pinned,
      className: pinned ? "text-foreground" : "text-muted-foreground",
    },
    onEmit: { Pressed: () => onPress },
  });

export const WrapToggleButton = <M>(h: Html.H<M>, wrap: boolean, onPress: M) =>
  ToolbarToggle(h, {
    key: "wrap",
    props: {
      label: "Wrap long lines",
      icon: "wrap",
      pressed: wrap,
      ...(wrap ? { className: "bg-secondary text-secondary-foreground" } : {}),
    },
    onEmit: { Pressed: () => onPress },
  });
