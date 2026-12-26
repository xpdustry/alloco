import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { Dialog } from "../ui/Dialog.ts";
import { Icon, type IconName } from "../ui/Icons.ts";

const Drawn = <M>(h: Html.H<M>, icon: IconName) =>
  h.span
    .class("inline-grid size-6 place-items-center rounded-md bg-muted align-middle")
    .children(Icon(h, icon));

const Step = <M, const C extends View.Children<M>>(h: Html.H<M>, at: number, children: C) =>
  h.li
    .class("flex items-center gap-3")
    .children(
      h.span
        .class(
          "grid size-7 shrink-0 place-items-center rounded-full bg-muted text-xs font-semibold tabular-nums",
        )
        .attr("aria-hidden", "true")
        .children(`${at}`),
      h.span.class("min-w-0 flex-1 leading-6").children(children),
    );

/** iOS has no install prompt, so this says how to add the panel to the Home Screen. */
export const InstallHelp = <M>(
  h: Html.H<M>,
  options: { readonly open: boolean; readonly onClose: M },
) =>
  Dialog(h, {
    key: "install-help",
    open: options.open,
    onClose: options.onClose,
    title: "Install Alloco",
    description: "Open it from your Home Screen, full screen, like any other app.",
    body: () => [
      h.ol
        .class("flex flex-col gap-3 pb-1")
        .children(
          Step(h, 1, [
            "Tap ",
            Drawn(h, "shareIos"),
            " Share: in the ",
            Drawn(h, "textStart"),
            " menu beside the address, or in the toolbar.",
          ]),
          Step(h, 2, [
            "Choose ",
            Drawn(h, "plusSquare"),
            " Add to Home Screen, under View More if it is not shown.",
          ]),
          Step(h, 3, ["Tap Add."]),
        ),
    ],
  });
