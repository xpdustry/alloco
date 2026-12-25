import type { Html } from "effect/ui/html";

import { CopyValue } from "../../ui/CopyValue.ts";

export const CopyFrame = <M>(
  h: Html.H<M>,
  options: { readonly key: string; readonly text: string; readonly what: string },
) =>
  h.div
    .key(options.key)
    .class("min-w-0 rounded-lg border bg-muted/20 px-2.5 py-1.5 text-sm wrap-anywhere")
    .children(
      CopyValue(h, {
        key: options.key,
        props: { text: options.text, what: options.what, long: "wrap" },
      }),
    );
