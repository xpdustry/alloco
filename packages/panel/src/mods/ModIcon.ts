import * as Effect from "effect/Effect";
import { Component, Mount } from "effect/ui";
import type { Html } from "effect/ui/html";

import { Icon } from "../ui/Icons.ts";

/** Icons up to this size are pixel art, which stays sharp only when scaled without smoothing. */
const PIXEL_ART_AT_MOST = 64;

const Settle = Mount.make("SettleModIcon", {}, (image: HTMLImageElement) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const listening = new AbortController();
      const settled = (state: "loaded" | "failed") => {
        image.dataset["icon"] = state;
        if (state === "loaded" && image.naturalWidth <= PIXEL_ART_AT_MOST) {
          image.style.imageRendering = "pixelated";
        }
      };
      image.addEventListener("load", () => settled("loaded"), listening);
      image.addEventListener("error", () => settled("failed"), listening);
      if (image.complete) settled(image.naturalWidth > 0 ? "loaded" : "failed");
      return listening;
    }),
    (listening) => Effect.sync(() => listening.abort()),
  ).pipe(Effect.as(Component.noop)),
);

/** A mod's icon over the box icon, which shows until it loads and stays when there is none. */
export const ModIcon = <M>(h: Html.H<M>, src: string | null, dim = false) =>
  h.div
    .class(
      "group/icon relative grid size-8 shrink-0 place-items-center self-start overflow-hidden rounded-md bg-muted text-muted-foreground",
      dim && "opacity-50",
    )
    .children(
      Icon(h, "package", "group-has-[img[data-icon=loaded]]/icon:invisible"),
      src === null
        ? null
        : h.img
            .key(src)
            .class(
              "absolute inset-0 size-full object-contain opacity-0 data-[icon=loaded]:opacity-100",
            )
            .attrs({ src, alt: "", width: "32", height: "32", loading: "lazy", decoding: "async" })
            .onMount(Settle()),
    );
