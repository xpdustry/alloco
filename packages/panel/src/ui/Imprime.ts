import * as Schema from "effect/Schema";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { cn } from "./cn.ts";

type Dye = "light" | "mid" | "deep" | "shade" | "accent" | "highlight" | "shadow";
type Cut = readonly [
  x: number,
  y: number,
  size: number,
  turn: 0 | 1 | 2 | 3,
  dye: Dye,
  rings: number,
  dotted?: boolean,
];

const PRINTS: readonly (readonly Cut[])[] = [
  [
    [100, -15, 165, 0, "shade", 12],
    [162, 18, 119, 2, "deep", 11],
    [220, -31, 97, 0, "light", 7],
    [247, 10, 109, 2, "accent", 13, true],
    [336, -16, 116, 0, "deep", 10, true],
    [376, 27, 84, 2, "light", 8],
    [321, 67, 48, 3, "shadow", 4],
  ],
  [
    [146, 3, 118, 3, "shade", 9],
    [185, -23, 109, 1, "deep", 10],
    [246, 21, 106, 3, "accent", 10, true],
    [286, -37, 96, 1, "highlight", 9],
    [331, 19, 108, 3, "shade", 10],
    [362, -12, 98, 1, "mid", 11],
    [388, 60, 74, 2, "deep", 7],
  ],
  [
    [155, -33, 144, 2, "shade", 11],
    [241, -17, 93, 0, "accent", 10],
    [239, 76, 93, 3, "light", 10],
    [334, -17, 93, 1, "deep", 10],
    [334, 76, 93, 2, "mid", 10],
    [288, 29, 46, 2, "shadow", 5],
    [334, 29, 46, 3, "highlight", 5],
    [424, -8, 88, 0, "deep", 9],
  ],
  [
    [137, -4, 128, 2, "shade", 12],
    [184, -36, 125, 0, "deep", 10],
    [236, 39, 106, 2, "accent", 9],
    [307, -69, 123, 1, "accent", 14, true],
    [308, 56, 123, 2, "highlight", 14],
    [404, -24, 87, 0, "deep", 8],
    [408, 36, 95, 3, "mid", 7],
  ],
];

const layoutFor = (id: string) => {
  let hash = 2166136261;
  for (const char of id) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return (hash >>> 0) % PRINTS.length;
};

const Slice = <M>(h: Html.H<M>, [x, y, size, turn, dye, count, dotted]: Cut) => {
  const step = size / (count + 1);
  return h.g
    .attr("transform", `translate(${x} ${y}) rotate(${90 * turn} ${size / 2} ${size / 2})`)
    .children(
      h.path.attrs({
        d: `M0 0 H${size} A${size} ${size} 0 0 1 0 ${size}Z`,
        fill: `var(--print-${dye})`,
      }),
      Array.from({ length: count }, (_, i) => {
        const r = (i + 1) * step;
        const beads = dotted === true && r === Math.round(count * 0.68) * step;
        const d = `M${r} 0 A${r} ${r} 0 0 1 0 ${r}`;
        return h.g.attr("fill", "none").children(
          h.path.attrs({
            d,
            stroke: "var(--print-ink)",
            "stroke-width": `${step * (beads ? 1.12 : 0.26)}`,
          }),
          beads
            ? h.path.attrs({
                d,
                stroke: "var(--print-light)",
                "stroke-dasharray": `0.01 ${step * 1.25}`,
                "stroke-linecap": "round",
                "stroke-width": `${step * 0.48}`,
              })
            : null,
        );
      }),
    );
};

const ZERO_DYES = ["mid", "deep", "light", "shade"] as const;

export const ImprimeZero = <M>(h: Html.H<M>) =>
  h.svg
    .class("mx-1 inline-block -rotate-6 align-baseline forced-colors:hidden")
    .attrs({
      "aria-hidden": "true",
      viewBox: "-50 -50 100 100",
      width: "1cap",
      height: "1cap",
    })
    .children(
      ZERO_DYES.map((dye, index) =>
        h.g
          .attr("transform", `rotate(${index * 90})`)
          .children(Slice(h, [1, 1, 48, 0, dye, 5, index % 2 === 0])),
      ),
      h.circle.attrs({ r: "23", fill: "var(--background)" }),
    );

export const Artwork = Schema.Struct({ id: Schema.String, accent: Schema.NullOr(Schema.String) });
export type Artwork = typeof Artwork.Type;

const print = <M>(h: Html.H<M>, project: Artwork | undefined) =>
  h.svg
    .class(cn(project?.accent))
    .attrs({
      "data-accent": typeof project?.accent === "string" ? "" : undefined,
      "aria-hidden": "true",
      viewBox: "0 0 448 98",
      preserveAspectRatio: "xMaxYMid slice",
    })
    .children(
      (PRINTS[project === undefined ? 2 : layoutFor(project.id)] ?? []).map((cut) => Slice(h, cut)),
    );

export const Imprime = <M, const C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly artwork?: Artwork | undefined;
    readonly className?: string;
    readonly children: C;
  },
) =>
  h.div
    .class(options.className)
    .attr("data-slot", "imprime")
    .children(h.lazy(print, options.artwork), options.children);
