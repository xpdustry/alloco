import type { ReactNode } from "react";

import { colourOf, type Look } from "../projects/look.ts";

import "./imprime.css";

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

// A curved outside edge and two straight cuts. Each turn is a quarter rotation.
// The centre cuts use the project accent, its highlight and its shadow. The edges keep the theme.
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

// The project's ID, never its position, display name or the ID of an individual server.
const layoutFor = (id: string) => {
  let hash = 2166136261;
  for (const char of id) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return (hash >>> 0) % PRINTS.length;
};

function Slice({ cut }: { readonly cut: Cut }) {
  const [x, y, size, turn, dye, count, dotted] = cut;
  const step = size / (count + 1);
  return (
    <g transform={`translate(${x} ${y}) rotate(${90 * turn} ${size / 2} ${size / 2})`}>
      <path d={`M0 0 H${size} A${size} ${size} 0 0 1 0 ${size}Z`} fill={`var(--print-${dye})`} />
      {Array.from({ length: count }, (_, i) => (i + 1) * step).map((r) => {
        const beads = dotted && r === Math.round(count * 0.68) * step;
        const d = `M${r} 0 A${r} ${r} 0 0 1 0 ${r}`;
        return (
          <g key={r} fill="none">
            <path d={d} stroke="var(--print-ink)" strokeWidth={step * (beads ? 1.12 : 0.26)} />
            {beads ? (
              <path
                d={d}
                stroke="var(--print-light)"
                strokeDasharray={`0.01 ${step * 1.25}`}
                strokeLinecap="round"
                strokeWidth={step * 0.48}
              />
            ) : null}
          </g>
        );
      })}
    </g>
  );
}

/** A ring of the same four quarter cuts for the zero in 404. */
export function ImprimeZero() {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      viewBox="-50 -50 100 100"
      width="1cap"
      height="1cap"
      className="mx-1 inline-block -rotate-6 align-baseline forced-colors:hidden"
    >
      {(["mid", "deep", "light", "shade"] as const).map((dye, index) => (
        <g key={dye} transform={`rotate(${index * 90})`}>
          <Slice cut={[1, 1, 48, 0, dye, 5, index % 2 === 0]} />
        </g>
      ))}
      <circle r="23" fill="var(--background)" />
    </svg>
  );
}

/** Decorative header. Descendants supply all the information, including project identity. */
export function Imprime({
  project,
  children,
  className,
}: {
  /** Leave it out for the workspace's own print. `null` leaves the ground bare. */
  readonly project?: { readonly id: string; readonly look: Look } | null | undefined;
  readonly children: ReactNode;
  readonly className?: string;
}) {
  const pattern = project ? layoutFor(project.id) : 2;
  const accent = project && colourOf(project.look)?.fg;
  return (
    <div data-slot="imprime" className={className}>
      <svg
        className={accent ?? undefined}
        data-accent={accent ? "" : undefined}
        aria-hidden="true"
        focusable="false"
        viewBox="0 0 448 98"
        preserveAspectRatio="xMaxYMid slice"
      >
        {(project === null ? [] : PRINTS[pattern])?.map((cut) => (
          <Slice key={cut.join("-")} cut={cut} />
        ))}
      </svg>
      {children}
    </div>
  );
}
