import type { Catalog } from "@alloco/contract";

const ACCENTS: Readonly<Record<string, string>> = {
  rose: "text-rose-300",
  pink: "text-pink-300",
  fuchsia: "text-fuchsia-300",
  violet: "text-purple-400",
  purple: "text-violet-300",
  indigo: "text-indigo-300",
  blue: "text-blue-300",
  sky: "text-sky-300",
  cyan: "text-cyan-300",
  teal: "text-teal-300",
  emerald: "text-emerald-300",
  green: "text-green-400",
  lime: "text-lime-300",
  yellow: "text-yellow-200",
  stone: "text-stone-400",
};

export const COLOUR_IDS = Object.keys(ACCENTS);

export const COLOURS: ReadonlyArray<{
  readonly id: string;
  readonly label: string;
  readonly accent: string | null;
}> = [
  { id: "neutral", label: "Neutral", accent: null },
  ...Object.entries({
    rose: "Rose",
    pink: "Pink",
    fuchsia: "Fuchsia",
    violet: "Violet",
    purple: "Lavender",
    indigo: "Indigo",
    blue: "Blue",
    sky: "Sky",
    cyan: "Cyan",
    teal: "Teal",
    emerald: "Emerald",
    green: "Green",
    lime: "Lime",
    yellow: "Lemon",
    stone: "Taupe",
  }).map(([id, label]) => ({ id, label, accent: ACCENTS[id] ?? null })),
];

/** A stable colour for a project without a saved one. */
export const tintOf = (id: string) => {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash % COLOUR_IDS.length;
};

export const accentOf = ({ id, look }: Pick<Catalog.Project, "id" | "look">): string | null =>
  ACCENTS[look?.color ?? COLOUR_IDS[tintOf(id)] ?? ""] ?? null;
