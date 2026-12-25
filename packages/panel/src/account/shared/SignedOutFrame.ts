import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { AllocoLogo } from "../../ui/AllocoLogo.ts";
import { Imprime } from "../../ui/Imprime.ts";

export const SignedOutFrame = <M, const C extends View.Children<M>>(
  h: Html.H<M>,
  options: { readonly title: string; readonly children: C },
) =>
  h.main
    .class(
      "visible-frame grid w-full place-items-center overflow-y-auto px-safe desk:px-4 desk:py-8",
    )
    .children(
      h.div
        .class(
          "w-full min-w-0 overflow-clip text-sm phone:self-start desk:max-w-lg desk:rounded-xl desk:bg-card desk:ring-1 desk:ring-foreground/10",
        )
        .children(
          Imprime(h, {
            children: [
              h.header
                .class(
                  "flex min-h-26 flex-col justify-center gap-2 border-b px-5 pt-4 pb-3 phone:pt-safe-3 desk:px-6",
                )
                .children(
                  AllocoLogo(h, true),
                  h.h1.class("font-heading text-xl tracking-heading").children(options.title),
                ),
            ],
          }),
          h.div.class("p-5 desk:p-6").children(options.children),
        ),
    );
