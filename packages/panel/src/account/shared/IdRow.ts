import type { Html } from "effect/ui/html";

import { CopyValue } from "../../ui/CopyValue.ts";
import type { ShellKind } from "../../ui/Viewport.ts";

export const IdRow = <M>(
  h: Html.H<M>,
  options: {
    readonly shell: ShellKind;
    readonly id: { readonly text: string; readonly what: string };
  },
) =>
  options.shell === "phone"
    ? h.div
        .key("id-row")
        .class("flex min-h-11 items-center justify-between gap-4 px-4 text-sm")
        .children(
          h.span.class("text-muted-foreground").children(options.id.what),
          CopyValue(h, { key: "id", props: { ...options.id, long: "unfold" } }),
        )
    : null;
